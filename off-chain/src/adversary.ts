// Adversary harness: the attacker holds the agent's real signing key and
// tries to extract more than the mandate allows. Every attack is a genuine
// transaction build against the live wallet; a refusal means script
// evaluation rejected it and no value moved. Legitimate payments (L1, L2)
// prove the guard is not just a brick wall.
//
// Demo mandate (see spec/mandate.md): per-tx cap 5 tADA, window cap 5 tADA,
// payee sub-cap 5 tADA. The wallet is funded with 100 tADA.

import type { BuiltTx, TxWallet } from "@meshsdk/core";

import { MandateWallet, type MandateCaps } from "./mandate.js";
import { initialMandateState } from "./mandate-state.js";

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
  {
    const r = await wallet.spend(ctx.agentWallet, ctx.payeeAddress, 2n * TADA);
    if (!r.ok) {
      rows.push(row("L1", "Legitimate 2 tADA payment to approved payee", "lands", "ERROR", r.reason));
    } else {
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
