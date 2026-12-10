// Mandate state: the off-chain mirror of `mandate_cap`'s on-chain state
// machine (on-chain/lib/mandate/mandate_cap_logic.ak).
//
// The validator demands the wallet continuation datum carry EXACTLY the next
// history it computes, so this module must reproduce the Aiken logic bit for
// bit: prune rule, first-seen recipient order, fee record last. The unit
// tests in mandate-state.test.ts pin the same vectors the Aiken tests use;
// if the two ever disagree, the on-chain script wins and this file is wrong.

import { type Data, mConStr0, mConStr1 } from "@meshsdk/core";
import { credentialToData, type Credential } from "@contracts-library/meshjs";

/** Mirrors `max_history_records` in mandate_cap_logic.ak. */
export const MAX_HISTORY_RECORDS = 64;

/** One settled spend, mirroring `SpendRecord`. Times are POSIX ms. */
export interface SpendRecord {
  /** Upper bound of the validity range of the tx that made the spend. */
  atUpper: number;
  /** Lovelace charged against the caps. Always > 0. */
  amount: number;
  /** Payment credential charged (the wallet credential itself for fees). */
  recipient: Credential;
}

/** Mirrors `MandateState`. */
export interface MandateState {
  history: SpendRecord[];
}

/** The compile-time parameters of one `mandate_cap` instance. */
export interface MandateParams {
  /** The wallet's payment credential. */
  wallet: Credential;
  /** Hex asset name of the wallet's identifying NFT. */
  walletTokenName: string;
  /** Lovelace cap for any single transaction. */
  perTxCap: number;
  /** Rolling window length in POSIX ms (86_400_000 = 24h). */
  windowMs: number;
  /** Lovelace cap over any rolling window. */
  windowCap: number;
  /** Per-recipient rolling sub-caps. Unlisted recipients have a cap of 0. */
  recipientCaps: Array<{ recipient: Credential; cap: number }>;
}

/** The initial state a fresh `mandate_cap` instance is published with. */
export function initialMandateState(): MandateState {
  return { history: [] };
}

function credentialKey(c: Credential): string {
  return `${c.kind}:${c.hash.toLowerCase()}`;
}

function sameCredential(a: Credential, b: Credential): boolean {
  return credentialKey(a) === credentialKey(b);
}

/** Encode a `MandateState` as Plutus Data: `Constr 0 [records]`. */
export function mandateStateToData(state: MandateState): Data {
  return mConStr0([
    state.history.map((r) =>
      mConStr0([r.atUpper, r.amount, credentialToData(r.recipient)]),
    ),
  ]);
}

/** Encode `mandate_cap` parameters in blueprint order. */
export function mandateParamsToData(p: MandateParams): Data[] {
  const caps = new Map<Data, Data>();
  for (const { recipient, cap } of p.recipientCaps) {
    caps.set(credentialToData(recipient), cap);
  }
  return [
    credentialToData(p.wallet),
    p.walletTokenName,
    p.perTxCap,
    p.windowMs,
    p.windowCap,
    caps,
  ];
}

// --- Decoding (Plutus JSON from deserializeDatum) ---------------------------

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
  map?: Array<{ k: PlutusJson; v: PlutusJson }>;
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint"
    ? Number(index)
    : null;
}

function asInt(value: PlutusJson | undefined): number {
  const n = value?.int;
  if (typeof n !== "number" && typeof n !== "bigint") {
    throw new Error("Expected a Plutus integer");
  }
  return Number(n);
}

function decodeCredential(value: PlutusJson | undefined): Credential {
  const index = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((index !== 0 && index !== 1) || typeof hash !== "string") {
    throw new Error("Expected a Plutus credential");
  }
  return { kind: index === 0 ? "key" : "script", hash };
}

/** Decode a `MandateState` from Plutus JSON (as `deserializeDatum` returns). */
export function mandateStateFromPlutus(value: unknown): MandateState {
  const root = value as PlutusJson;
  if (constrIndex(root) !== 0) {
    throw new Error("MandateState is not Constr 0");
  }
  const records = root.fields?.[0]?.list ?? [];
  return {
    history: records.map((r) => {
      if (constrIndex(r) !== 0) throw new Error("SpendRecord is not Constr 0");
      return {
        atUpper: asInt(r.fields?.[0]),
        amount: asInt(r.fields?.[1]),
        recipient: decodeCredential(r.fields?.[2]),
      };
    }),
  };
}

// --- The state machine (mirror of validate_withdraw) ------------------------

export interface SpendIntent {
  /** Validity range lower bound (POSIX ms). */
  lower: number;
  /** Validity range upper bound (POSIX ms). */
  upper: number;
  /**
   * Net lovelace outflow from NFT-bearing wallet UTxOs (inputs minus
   * continuations). Includes any fee the wallet itself pays.
   */
  txSpend: number;
  /**
   * Payouts leaving the wallet, one entry per output in output order.
   * Outputs back to the wallet credential are not payouts.
   */
  payouts: Array<{ recipient: Credential; amount: number }>;
}

export type NextStateResult =
  | { ok: true; next: MandateState; effectiveSpend: number }
  | { ok: false; reason: string };

/**
 * Compute the exact next state `mandate_cap` will demand, or the reason the
 * spend is refused. Mirrors `validate_withdraw` in mandate_cap_logic.ak.
 */
export function computeNextState(
  params: MandateParams,
  state: MandateState,
  intent: SpendIntent,
): NextStateResult {
  const { lower, upper, txSpend } = intent;
  if (upper - lower > params.windowMs) {
    return { ok: false, reason: "validity range wider than the window" };
  }
  // Well-formed history: positive amounts, nothing future-dated.
  for (const r of state.history) {
    if (r.amount <= 0) return { ok: false, reason: "history record amount <= 0" };
    if (r.atUpper > upper) {
      return { ok: false, reason: "history record is future-dated" };
    }
  }
  // Prune: a record counts while any part of its window overlaps this tx's
  // earliest possible moment: at_upper + window > lower.
  const pruned = state.history.filter(
    (r) => r.atUpper + params.windowMs > lower,
  );
  // Sum payouts per recipient, first-seen output order.
  const payoutOrder: Credential[] = [];
  const payoutTotals = new Map<string, number>();
  for (const p of intent.payouts) {
    const key = credentialKey(p.recipient);
    if (!payoutTotals.has(key)) {
      payoutOrder.push(p.recipient);
      payoutTotals.set(key, 0);
    }
    payoutTotals.set(key, (payoutTotals.get(key) ?? 0) + p.amount);
  }
  const totalPayouts = [...payoutTotals.values()].reduce((a, b) => a + b, 0);
  // Co-funding cannot dilute: charge the larger of outflow and payouts.
  const effectiveSpend = Math.max(txSpend, totalPayouts);

  const newRecords: SpendRecord[] = [];
  for (const recipient of payoutOrder) {
    const amount = payoutTotals.get(credentialKey(recipient)) ?? 0;
    if (amount > 0) newRecords.push({ atUpper: upper, amount, recipient });
  }
  if (txSpend > totalPayouts) {
    newRecords.push({
      atUpper: upper,
      amount: txSpend - totalPayouts,
      recipient: params.wallet,
    });
  }
  const next: MandateState = { history: [...pruned, ...newRecords] };
  if (next.history.length > MAX_HISTORY_RECORDS) {
    return { ok: false, reason: "history would exceed 64 records" };
  }
  if (effectiveSpend > params.perTxCap) {
    return { ok: false, reason: "over the per-transaction cap" };
  }
  // An unlisted recipient (sub-cap 0) is reported first: "this recipient
  // may not receive anything" is the refusal that matters even when the
  // window also happens to be full. (The validator checks everything;
  // only the reported reason is ordered.)
  for (const recipient of payoutOrder) {
    const listed = params.recipientCaps.some((c) =>
      sameCredential(c.recipient, recipient),
    );
    if (!listed) {
      return { ok: false, reason: "over the recipient sub-cap" };
    }
  }
  const prunedTotal = pruned.reduce((a, r) => a + r.amount, 0);
  if (prunedTotal + effectiveSpend > params.windowCap) {
    return { ok: false, reason: "over the rolling window cap" };
  }
  for (const recipient of payoutOrder) {
    const subCap =
      params.recipientCaps.find((c) => sameCredential(c.recipient, recipient))
        ?.cap ?? 0;
    const prunedRecipient = pruned
      .filter((r) => sameCredential(r.recipient, recipient))
      .reduce((a, r) => a + r.amount, 0);
    const payout = payoutTotals.get(credentialKey(recipient)) ?? 0;
    if (prunedRecipient + payout > subCap) {
      return { ok: false, reason: "over the recipient sub-cap" };
    }
  }
  return { ok: true, next, effectiveSpend };
}

/** Total charged against the window at a given validity lower bound. */
export function windowSpendAt(
  params: MandateParams,
  state: MandateState,
  lower: number,
): number {
  return state.history
    .filter((r) => r.atUpper + params.windowMs > lower)
    .reduce((a, r) => a + r.amount, 0);
}

/** Constructor helpers re-exported for tests and the frontend. */
export { mConStr0, mConStr1 };
