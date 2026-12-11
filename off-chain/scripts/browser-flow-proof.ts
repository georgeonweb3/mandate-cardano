// Browser-flow proof: drive the exact CIP-30 code path the frontend uses
// (src/browser.ts) against preprod, with a CIP-30-shaped adapter over a
// MeshWallet standing in for the wallet extension.
//
// Why an adapter: the build VM's browser cannot install wallet extensions,
// so `window.cardano.<id>.enable()` cannot run here. Everything after
// enable() is identical to the browser: connectBrowserWallet's network
// guard and role derivation, MandateWallet deposit/spend builders against
// the deployed validators, BuiltTx.sign with the connected wallet, submit,
// and confirmation polling. The extension only replaces the adapter's
// signTx with its own signing prompt.
//
// Run from off-chain/:  npx tsx scripts/browser-flow-proof.ts [depositAda] [spendAda]
// Defaults: deposit 2 tADA (admin), spend 2 tADA to the payee (agent).
// Prints JSON receipts; record the hashes in README/PROOF notes.

import { readFileSync } from "node:fs";

import type { MeshWallet } from "@meshsdk/core";

import {
  browserDeposit,
  browserSpend,
  connectBrowserWallet,
  createBrowserMandate,
  type BrowserWalletLike,
  type FrontendDeployment,
} from "../src/browser.js";
import { mandateRuntime, waitForTx } from "../src/mandate-node.js";

const TADA = 1_000_000n;

/** CIP-30-shaped adapter: the surface BrowserWallet exposes to browser.ts. */
function cip30Adapter(wallet: MeshWallet): BrowserWalletLike {
  return {
    getChangeAddress: () => wallet.getChangeAddress(),
    getNetworkId: async () => 0,
    getUtxos: () => wallet.getUtxos(),
    signTx: (tx, partialSign, returnFullTx) =>
      wallet.signTx(tx, partialSign, returnFullTx),
    submitTx: (tx) => wallet.submitTx(tx),
    getLovelace: () => wallet.getLovelace(),
  };
}

async function main(): Promise<void> {
  const depositAda = BigInt(process.argv[2] ?? "2");
  const spendAda = BigInt(process.argv[3] ?? "2");
  const runtime = await mandateRuntime();
  const frontend = JSON.parse(
    readFileSync("../frontend/deployment.json", "utf-8"),
  ) as FrontendDeployment;
  const mandate = createBrowserMandate(frontend, { provider: runtime.provider });

  const receipts: Record<string, unknown> = {
    ranAt: new Date().toISOString(),
    walletAddress: mandate.wallet.scripts.walletAddress,
  };

  // 1) Deposit via the browser path (admin adapter; anyone may deposit).
  const admin = await connectBrowserWallet("proof-adapter", mandate.deployment, {
    payeeKeyHash: mandate.payeeKeyHash,
    enable: async () => cip30Adapter(runtime.adminWallet),
  });
  console.log(`connected admin: ${admin.address} role=${admin.role}`);
  const deposit = await browserDeposit(mandate, admin, depositAda * TADA);
  console.log(`deposit: ${JSON.stringify(deposit)}`);
  if (!deposit.ok) throw new Error(`deposit refused: ${deposit.reason}`);
  await waitForTx(runtime.provider, deposit.txHash);
  console.log(`deposit confirmed: ${deposit.txHash}`);
  receipts.deposit = { ...deposit, ada: Number(depositAda), role: admin.role };

  // 2) Spend via the browser path (agent adapter; member key required).
  const agent = await connectBrowserWallet("proof-adapter", mandate.deployment, {
    payeeKeyHash: mandate.payeeKeyHash,
    enable: async () => cip30Adapter(runtime.agentWallet),
  });
  console.log(`connected agent: ${agent.address} role=${agent.role} canSpend=${agent.canSpend}`);
  const spend = await browserSpend(mandate, agent, spendAda * TADA);
  console.log(`spend: ${JSON.stringify(spend)}`);
  if (!spend.ok) throw new Error(`spend refused: ${spend.reason}`);
  await waitForTx(runtime.provider, spend.txHash);
  console.log(`spend confirmed: ${spend.txHash}`);
  receipts.spend = { ...spend, ada: Number(spendAda), role: agent.role };

  // 3) A refusal through the same path: 50 tADA must be refused by the
  // mandate mirror before anything is signed.
  const refused = await browserSpend(mandate, agent, 50n * TADA);
  console.log(`overspend refusal: ${JSON.stringify(refused)}`);
  receipts.overspendRefusal = refused;

  console.log(`RECEIPTS ${JSON.stringify(receipts, null, 2)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
