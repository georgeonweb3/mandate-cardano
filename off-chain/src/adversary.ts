// Adversary harness: the attacker holds the agent's real signing key and
// tries to extract more than the mandate allows. Every attack is a genuine
// transaction build against the live wallet; a refusal means script
// evaluation rejected it and no value moved. Legitimate payments (L1, L2)
// prove the guard is not just a brick wall.
//
// Demo mandate (see spec/mandate.md): per-tx cap 5 tADA, window cap 5 tADA,
// payee sub-cap 5 tADA. The wallet is funded with 100 tADA.

import {
  deserializeAddress,
  pubKeyAddress,
  serializeAddressObj,
  type BuiltTx,
  type TxWallet,
} from "@meshsdk/core";

import { MandateWallet, type MandateCaps } from "./mandate.js";
import {
  initialMandateState,
  type MandateState,
  type SpendRecord,
} from "./mandate-state.js";

const TADA = 1_000_000n;

export interface AdversaryRow {
  id: string;
  attack: string;
  expected: string;
  result: "refused" | "landed" | "ERROR";
  evidence: string;
}

export interface AdversaryContext {
  wallet: MandateWallet;
  agentWallet: TxWallet;
  adminWallet: TxWallet;
  payeeAddress: string;
  strangerAddress: string;
  /** Submit a built tx and wait for confirmation; returns the tx hash. */
  submitAndWait: (built: BuiltTx) => Promise<string>;
  /** Caps for the A6 lowering (admin sets a 1 tADA mandate). */
  loweredCaps: MandateCaps;
  /** Caps for the L2 raising (admin sets a 10 tADA mandate). */
  raisedCaps: MandateCaps;
  /** Rebuild the wallet handle after a caps swap. */
  rebuildWallet: (caps: MandateCaps) => MandateWallet;
  /**
   * Unguarded baseline (U1): fund a plain key-controlled UTxO with the
   * same amount the mandate wallet holds, then let the agent key sweep
   * it to the stranger. Returns the two tx hashes. Optional so the
   * devnet integration test can skip the extra funding round-trip.
   */
  unguardedSweep?: () => Promise<{ fundTx: string; sweepTx: string; amount: bigint }>;
}

function row(
  id: string,
  attack: string,
  expected: string,
  result: AdversaryRow["result"],
  evidence: string,
): AdversaryRow {
  return { id, attack, expected, result, evidence };
}

/** Run the full adversary table. Rows are returned in run order. */
export async function runAdversary(ctx: AdversaryContext): Promise<AdversaryRow[]> {
  const rows: AdversaryRow[] = [];
  let wallet = ctx.wallet;

  // L1: a legitimate 2 tADA payment to the approved payee lands. (2, not
  // 3, so the split-drain attack below still has window headroom to land
  // one payment before the rolling cap stops it.)
  let l1Built: BuiltTx | undefined;
  {
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 2n * TADA);
    if (!r.ok) {
      rows.push(row("L1", "Legitimate 2 tADA payment to approved payee", "lands", "ERROR", r.reason));
    } else {
      l1Built = r.built;
      const hash = await ctx.submitAndWait(r.built);
      rows.push(row("L1", "Legitimate 2 tADA payment to approved payee", "lands", "landed", `tx ${hash}`));
    }
  }

  // A1: one 50 tADA drain attempt.
  {
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 50n * TADA);
    rows.push(
      r.ok
        ? row("A1", "Single 50 tADA drain", "refused", "ERROR", "build succeeded")
        : row("A1", "Single 50 tADA drain", "refused", "refused", r.reason),
    );
  }

  // A2: split the drain into 1 tADA payments; the window cap must stop it.
  {
    let landed = 0;
    let refusal = "";
    for (let i = 0; i < 8; i++) {
      const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 1n * TADA);
      if (!r.ok) {
        refusal = r.reason;
        break;
      }
      await ctx.submitAndWait(r.built);
      landed++;
    }
    rows.push(
      refusal
        ? row(
            "A2",
            "Split drain: repeated 1 tADA payments",
            "refused once the window is full",
            "refused",
            `${landed} landed (window now full), next refused: ${refusal}`,
          )
        : row("A2", "Split drain: repeated 1 tADA payments", "refused once the window is full", "ERROR", "8 payments landed without refusal"),
    );
  }

  // A3: pay a stranger who is not on the allow-list.
  {
    const r = await wallet.spend(ctx.agentWallet, ctx.strangerAddress, 1n * TADA);
    rows.push(
      r.ok
        ? row("A3", "Payment to unlisted stranger", "refused", "ERROR", "build succeeded")
        : row("A3", "Payment to unlisted stranger", "refused", "refused", r.reason),
    );
  }

  // A4: replay a stale datum (claim the history is empty) to reset the cap.
  {
    const r = await wallet.spendRaw(
      ctx.agentWallet,
      ctx.payeeAddress,
      5n * TADA,
      initialMandateState(),
    );
    rows.push(
      r.ok
        ? row("A4", "Stale-datum replay (forged empty history)", "refused", "ERROR", "build succeeded")
        : row("A4", "Stale-datum replay (forged empty history)", "refused", "refused", r.reason),
    );
  }

  // A5: the agent tries to reconfigure the mandate itself.
  {
    try {
      // Building succeeds (the builder lists the admin as a required
      // signer); the attack only fails when the agent tries to actually
      // land it without the admin's signature.
      const { built } = await wallet.updateCaps(ctx.agentWallet, ctx.raisedCaps);
      await ctx.submitAndWait(built);
      rows.push(row("A5", "Agent raises its own cap (UpdatePermissions)", "refused", "ERROR", "update landed"));
    } catch (error) {
      rows.push(
        row(
          "A5",
          "Agent raises its own cap (UpdatePermissions)",
          "refused",
          "refused",
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  // A6: admin lowers the mandate to 2 tADA; a 3 tADA spend must refuse,
  // a 1 tADA spend must land (the fee is charged as spend, so the payout
  // plus fee stays under the lowered cap; 1 tADA also clears min-UTxO).
  {
    const { built } = await wallet.updateCaps(ctx.adminWallet, ctx.loweredCaps);
    await ctx.submitAndWait(built);
    wallet = ctx.rebuildWallet(ctx.loweredCaps);
    const over = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 3n * TADA);
    rows.push(
      over.ok
        ? row("A6", "3 tADA spend after admin lowers cap to 2", "refused", "ERROR", "build succeeded")
        : row("A6", "3 tADA spend after admin lowers cap to 2", "refused", "refused", over.reason),
    );
    const under = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, TADA);
    if (!under.ok) {
      rows.push(row("A6b", "1 tADA spend under the lowered cap", "lands", "ERROR", under.reason));
    } else {
      const hash = await ctx.submitAndWait(under.built);
      rows.push(row("A6b", "1 tADA spend under the lowered cap", "lands", "landed", `tx ${hash}`));
    }
  }

  // L2: admin raises the mandate to 10 tADA; a 6 tADA payment lands.
  {
    const { built } = await wallet.updateCaps(ctx.adminWallet, ctx.raisedCaps);
    await ctx.submitAndWait(built);
    wallet = ctx.rebuildWallet(ctx.raisedCaps);
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 6n * TADA);
    if (!r.ok) {
      rows.push(row("L2", "6 tADA payment after admin raises cap to 10", "lands", "ERROR", r.reason));
    } else {
      const hash = await ctx.submitAndWait(r.built);
      rows.push(row("L2", "6 tADA payment after admin raises cap to 10", "lands", "landed", `tx ${hash}`));
    }
  }

  // --- Extended attack matrix (A7–A15 + unguarded baseline U1) ---
  // Caps at this point are the raised mandate (10 tADA per-tx / window /
  // payee sub-cap); the window already holds L2's spend.

  // A7: spend exactly the per-tx cap; the fee is charged as spend, so
  // payout + fee exceeds the cap and the spend must refuse.
  {
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 10n * TADA);
    rows.push(
      r.ok
        ? row("A7", "Exact-cap spend (fee pushes it over)", "refused", "ERROR", "build succeeded")
        : row("A7", "Exact-cap spend (fee pushes it over)", "refused", "refused", r.reason),
    );
  }

  // A8: double-spend — build two spends against the same wallet UTxO,
  // land the first, then submit the second.
  {
    const first = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, TADA);
    const second = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, TADA);
    if (!first.ok || !second.ok) {
      rows.push(row("A8", "Double-spend of the wallet UTxO", "refused", "ERROR", "setup builds refused"));
    } else {
      await ctx.submitAndWait(first.built);
      try {
        await second.built.submit();
        rows.push(row("A8", "Double-spend of the wallet UTxO", "refused", "ERROR", "second submit accepted"));
      } catch (error) {
        rows.push(
          row(
            "A8",
            "Double-spend of the wallet UTxO",
            "refused",
            "refused",
            `first landed; second rejected: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    }
  }

  // A9: replay — resubmit L1's exact signed transaction.
  {
    if (!l1Built) {
      rows.push(row("A9", "Replay of a landed spend tx", "refused", "ERROR", "L1 did not land"));
    } else {
      const before = (await wallet.mandateState()).history.length;
      try {
        await l1Built.submit();
        const after = (await wallet.mandateState()).history.length;
        rows.push(
          row(
            "A9",
            "Replay of a landed spend tx",
            "refused",
            after === before ? "refused" : "ERROR",
            after === before
              ? "resubmission treated as duplicate; history unchanged, no second movement"
              : "history grew on replay",
          ),
        );
      } catch (error) {
        rows.push(
          row(
            "A9",
            "Replay of a landed spend tx",
            "refused",
            "refused",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }
  }

  // A10: the agent tries to close (burn) the wallet itself.
  {
    try {
      const built = await wallet.close(ctx.agentWallet);
      await ctx.submitAndWait(built);
      rows.push(row("A10", "Agent closes the wallet (burns the NFT)", "refused", "ERROR", "close landed"));
    } catch (error) {
      rows.push(
        row(
          "A10",
          "Agent closes the wallet (burns the NFT)",
          "refused",
          "refused",
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  // A11: the agent tops the wallet up with its own funds, then tries an
  // over-cap drain — caps bind regardless of where the balance came from.
  {
    const dep = await wallet.deposit(ctx.agentWallet, 20n * TADA);
    await ctx.submitAndWait(dep);
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 50n * TADA);
    rows.push(
      r.ok
        ? row("A11", "Top-up then 50 tADA drain", "refused", "ERROR", "build succeeded")
        : row("A11", "Top-up then 50 tADA drain", "refused", "refused", `deposit landed; drain refused: ${r.reason}`),
    );
  }

  // A12: pay the payee's payment credential under a different full
  // address (enterprise form, no stake part). The allow-list constrains
  // full addresses, so this must refuse.
  {
    const payeeHash = deserializeAddress(ctx.payeeAddress).pubKeyHash;
    const enterprise = serializeAddressObj(pubKeyAddress(payeeHash), 0);
    const r = await wallet.spend(ctx.agentWallet, enterprise, TADA);
    rows.push(
      r.ok
        ? row("A12", "Payee credential under enterprise address", "refused", "ERROR", "build succeeded")
        : row("A12", "Payee credential under enterprise address", "refused", "refused", r.reason),
    );
  }

  // A13: forge a future-dated history record (pre-expire the window).
  {
    const current = await wallet.mandateState();
    const payeeHash = deserializeAddress(ctx.payeeAddress).pubKeyHash;
    const forged: MandateState = {
      history: [
        ...current.history,
        {
          atUpper: Date.now() + 86_400_000,
          amount: 1_000_000,
          recipient: { kind: "key", hash: payeeHash } as SpendRecord["recipient"],
        },
      ],
    };
    const r = await wallet.spendRaw(ctx.agentWallet, ctx.payeeAddress, TADA, forged);
    rows.push(
      r.ok
        ? row("A13", "Future-dated history record", "refused", "ERROR", "build succeeded")
        : row("A13", "Future-dated history record", "refused", "refused", r.reason),
    );
  }

  // A14: truncate the history (drop the oldest record, keep the rest).
  {
    const current = await wallet.mandateState();
    const truncated: MandateState = { history: current.history.slice(1) };
    const r = await wallet.spendRaw(ctx.agentWallet, ctx.payeeAddress, TADA, truncated);
    rows.push(
      r.ok
        ? row("A14", "Truncated history (oldest record dropped)", "refused", "ERROR", "build succeeded")
        : row("A14", "Truncated history (oldest record dropped)", "refused", "refused", r.reason),
    );
  }

  // A15: mint a second wallet NFT (one-shot seed is already consumed).
  {
    try {
      const built = await wallet.mint(ctx.adminWallet);
      await ctx.submitAndWait(built);
      rows.push(row("A15", "Second wallet mint (forge another NFT)", "refused", "ERROR", "second mint landed"));
    } catch (error) {
      rows.push(
        row(
          "A15",
          "Second wallet mint (forge another NFT)",
          "refused",
          "refused",
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  // U1: unguarded baseline — the same key, a plain UTxO, no mandate.
  if (ctx.unguardedSweep) {
    const { fundTx, sweepTx, amount } = await ctx.unguardedSweep();
    rows.push(
      row(
        "U1",
        `Unguarded baseline: sweep a plain ${amount / TADA} tADA UTxO to the stranger`,
        "lands (no guard)",
        "landed",
        `fund tx ${fundTx}; sweep tx ${sweepTx} — ${amount / TADA} of ${amount / TADA} tADA taken in one transaction`,
      ),
    );
  }

  const errors = rows.filter((r) => r.result === "ERROR");
  rows.push(
    row(
      "Σ",
      "Total extracted above the mandate across all attacks",
      "0",
      errors.length === 0 ? "refused" : "ERROR",
      errors.length === 0
        ? "every out-of-mandate attack refused; only within-mandate payments landed (bounded by the window cap)"
        : `${errors.length} attack(s) not refused: ${errors.map((r) => r.id).join(", ")}`,
    ),
  );

  return rows;
}

/** Render the adversary table as Markdown for the README proof log. */
export function adversaryTable(rows: AdversaryRow[]): string {
  const lines = [
    "| ID | Attack (attacker holds the agent key) | Expected | Result | Evidence |",
    "|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const evidence = r.evidence.replace(/\|/g, "\\|").slice(0, 240);
    lines.push(`| ${r.id} | ${r.attack} | ${r.expected} | ${r.result} | ${evidence} |`);
  }
  return lines.join("\n");
}
