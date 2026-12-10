// Unit tests for the off-chain mandate state mirror. These vectors mirror
// on-chain/lib/mandate/mandate_cap_logic.test.ak (same caps, same cases):
// if a case passes here but fails on-chain (or the reverse), the mirror is
// wrong and spends will be refused by the exact-state check.

import { describe, expect, it } from "vitest";

import type { Credential } from "@contracts-library/meshjs";

import {
  computeNextState,
  initialMandateState,
  type MandateParams,
  type MandateState,
} from "./mandate-state.js";

const wallet: Credential = { kind: "script", hash: "aa".repeat(28) };
const payee: Credential = { kind: "key", hash: "bb".repeat(28) };
const stranger: Credential = { kind: "key", hash: "cc".repeat(28) };

const params: MandateParams = {
  wallet,
  walletTokenName: "6d616e646174652d77616c6c6574",
  perTxCap: 60,
  windowMs: 1000,
  windowCap: 100,
  recipientCaps: [{ recipient: payee, cap: 80 }],
};

function spend(
  state: MandateState,
  lower: number,
  upper: number,
  amount: number,
  recipient: Credential = payee,
  txSpend: number = amount,
) {
  return computeNextState(params, state, {
    lower,
    upper,
    txSpend,
    payouts: amount > 0 ? [{ recipient, amount }] : [],
  });
}

describe("mandate state mirror", () => {
  it("L1: a legitimate spend lands and records history", () => {
    const r = spend(initialMandateState(), 0, 100, 40);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.next.history).toEqual([
        { atUpper: 100, amount: 40, recipient: payee },
      ]);
    }
  });

  it("L1: a spend exactly at the per-tx cap lands", () => {
    expect(spend(initialMandateState(), 0, 100, 60).ok).toBe(true);
  });

  it("A1: over the per-tx cap is refused", () => {
    const r = spend(initialMandateState(), 0, 100, 61);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("per-transaction");
  });

  it("A1: over the window cap is refused even under the per-tx cap", () => {
    const s1 = spend(initialMandateState(), 0, 100, 60);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const r = spend(s1.next, 100, 200, 41);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("window cap");
  });

  it("A2: split spends fill the window; the sub-cap binds first", () => {
    let state = initialMandateState();
    for (const [lower, upper] of [
      [0, 100],
      [100, 200],
      [200, 300],
      [300, 400],
    ] as const) {
      const r = spend(state, lower, upper, 20);
      expect(r.ok).toBe(true);
      if (r.ok) state = r.next;
    }
    // 80 spent to payee: sub-cap reached, global window has 20 left.
    const r = spend(state, 400, 500, 1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("sub-cap");
  });

  it("A2b: the fixed-bucket boundary attack is refused", () => {
    // Spend 60 with validity ending at 1999 (end of a hypothetical fixed
    // bucket [1000,2000)); a bucketed cap would reset at 2000.
    const s1 = spend(initialMandateState(), 1900, 1999, 60);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    // At 2001 the rolling window still counts the 1999 spend.
    const r = spend(s1.next, 2001, 2100, 41);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("window cap");
  });

  it("A2b: the record expires only a full window after its upper bound", () => {
    const s1 = spend(initialMandateState(), 1900, 1999, 60);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    // 1ms early: still counts.
    expect(spend(s1.next, 2998, 3050, 41).ok).toBe(false);
    // At 1999 + 1000 = 2999 lower: pruned, spend lands.
    const r = spend(s1.next, 2999, 3050, 41);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.next.history).toEqual([
        { atUpper: 3050, amount: 41, recipient: payee },
      ]);
    }
  });

  it("A3: an unlisted recipient is refused (sub-cap 0)", () => {
    const r = spend(initialMandateState(), 0, 100, 10, stranger);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("sub-cap");
  });

  it("A3: split outputs to one recipient are summed", () => {
    const r = computeNextState(params, initialMandateState(), {
      lower: 0,
      upper: 100,
      txSpend: 70,
      payouts: [
        { recipient: payee, amount: 35 },
        { recipient: payee, amount: 35 },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("per-transaction");
  });

  it("A4: a future-dated history record is refused", () => {
    const forged: MandateState = {
      history: [{ atUpper: 500, amount: 10, recipient: payee }],
    };
    const r = spend(forged, 0, 100, 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("future-dated");
  });

  it("fee paid from the wallet counts against the caps", () => {
    // Payout 55 + wallet-paid fee 10 => effective 65 > per-tx 60.
    const r = spend(initialMandateState(), 0, 100, 55, payee, 65);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("per-transaction");
  });

  it("co-funding cannot dilute: payouts larger than outflow still charge", () => {
    // Wallet outflow 10 but 70 reaches the payee (co-funded): charge 70.
    const r = computeNextState(params, initialMandateState(), {
      lower: 0,
      upper: 100,
      txSpend: 10,
      payouts: [{ recipient: payee, amount: 70 }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("per-transaction");
  });

  it("a validity range wider than the window is refused", () => {
    const r = spend(initialMandateState(), 0, 1001, 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("wider than the window");
  });

  it("a zero-outflow spend only prunes", () => {
    const s1 = spend(initialMandateState(), 0, 100, 50);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const r = spend(s1.next, 2000, 2100, 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.next.history).toEqual([]);
  });
});
