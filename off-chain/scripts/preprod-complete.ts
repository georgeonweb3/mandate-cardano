// Preprod deployment completion: verify the mandate wallet is minted on
// preprod, top its balance up to 1,000 tADA (the adversary-eval stake),
// make sure the agent holds collateral headroom, and write
// frontend/deployment.json. Idempotent: safe to re-run after a partial
// init (settings launched, mint/deposit interrupted by an egress window).
//
// Run: npx tsx scripts/preprod-complete.ts

import { writeFileSync } from "node:fs";

import { deserializeAddress } from "@meshsdk/core";

import { bundledBlueprint } from "../src/contract.js";
import { MandateWallet } from "../src/mandate.js";
import { loadDeployment, mandateRuntime, submitAndWait } from "../src/mandate-node.js";

function blueprint() {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled; run just build first");
  return bundledBlueprint;
}

const TADA = 1_000_000n;
const TARGET = 1000n * TADA;

const runtime = await mandateRuntime();
const deployment = loadDeployment();
if (!deployment) throw new Error("No mandate-deployment.json — run `mandate init` first");

const wallet = new MandateWallet({
  provider: runtime.provider,
  network: runtime.network,
  blueprint: blueprint(),
  deployment,
});

console.log(`network: ${process.env.CARDANO_NETWORK ?? "preprod"}`);
console.log(`wallet address: ${wallet.scripts.walletAddress}`);
console.log(`wallet policy: ${wallet.scripts.walletPolicy}`);
console.log(`mandate_cap hash: ${wallet.scripts.mandateHash}`);
console.log(`allow-list hash: ${wallet.scripts.allowListHash}`);
console.log(`settings address: ${wallet.scripts.settingsAddress}`);
console.log(`settings seed: ${deployment.settingsSeedUtxo.txHash}#${deployment.settingsSeedUtxo.outputIndex}`);

let utxo = await wallet.walletUtxo();
if (!utxo) {
  console.log("wallet not minted — minting now");
  const mintTx = await submitAndWait(runtime.provider, await wallet.mint(runtime.adminWallet));
  console.log(`Wallet minted: ${mintTx}`);
  utxo = await wallet.walletUtxo();
  if (!utxo) throw new Error("wallet UTxO still missing after mint");
} else {
  console.log(`wallet UTxO present: ${utxo.input.txHash}#${utxo.input.outputIndex}`);
}

const balance = BigInt(
  utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
);
console.log(`wallet balance: ${balance / TADA} tADA`);
if (balance < TARGET) {
  const topUp = TARGET - balance;
  const depositTx = await submitAndWait(
    runtime.provider,
    await wallet.deposit(runtime.adminWallet, topUp),
  );
  console.log(`Deposited ${topUp / TADA} tADA: ${depositTx}`);
}

// Agent collateral headroom (script spends need a collateral UTxO).
const agentUtxos = await runtime.provider.fetchAddressUTxOs(runtime.agentAddress);
const agentBalance = agentUtxos.reduce(
  (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
  0n,
);
console.log(`agent balance: ${agentBalance / TADA} tADA across ${agentUtxos.length} UTxO(s)`);
if (agentBalance < 20n * TADA) {
  const { output, TxBuilder } = await import("@meshsdk/core");
  const builder = new TxBuilder({ network: runtime.network, provider: runtime.provider });
  const fundTx = await submitAndWait(
    runtime.provider,
    await builder.build(
      output({ address: runtime.agentAddress, value: { lovelace: 50n * TADA } }),
      { payer: runtime.adminWallet },
    ),
  );
  console.log(`agent funded 50 tADA: ${fundTx}`);
}

const agentHash = deserializeAddress(runtime.agentAddress).pubKeyHash;
const adminHash = deserializeAddress(runtime.adminAddress).pubKeyHash;
const payeeHash = deserializeAddress(runtime.payeeAddress).pubKeyHash;
const doc = {
  network: process.env.CARDANO_NETWORK ?? "preprod",
  walletAddress: wallet.scripts.walletAddress,
  walletPolicyId: wallet.scripts.walletPolicy,
  walletTokenName: wallet.scripts.walletUnit.slice(wallet.scripts.walletPolicy.length),
  mandateScriptHash: wallet.scripts.mandateHash,
  allowListScriptHash: wallet.scripts.allowListHash,
  settingsAddress: wallet.scripts.settingsAddress,
  adminKeyHash: adminHash,
  agentKeyHash: agentHash,
  payeeAddress: runtime.payeeAddress,
  caps: {
    perTxCap: deployment.caps.perTxCap,
    windowMs: deployment.caps.windowMs,
    windowCap: deployment.caps.windowCap,
    recipientCaps: [{ recipientKeyHash: payeeHash, cap: deployment.caps.recipientCaps[0]?.cap ?? 0 }],
  },
};
writeFileSync("../frontend/deployment.json", JSON.stringify(doc, null, 2) + "\n");
console.log("Wrote ../frontend/deployment.json");
console.log("PREPROD-COMPLETE OK");
