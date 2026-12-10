// Restore the demo mandate (5 tADA per-tx / window / recipient caps, 1 h
// window) after the adversary run raised caps to 10 for L2, and rewrite
// frontend/deployment.json so the dashboard matches the chain.
// Run: npx tsx scripts/restore-caps.ts
import { writeFileSync } from "node:fs";

import { deserializeAddress } from "@meshsdk/core";

import { bundledBlueprint } from "../src/contract.js";
import { decodeWalletSpenders, deriveScripts, MandateWallet } from "../src/mandate.js";
import {
  loadDeployment,
  mandateRuntime,
  saveDeployment,
  submitAndWait,
} from "../src/mandate-node.js";

if (bundledBlueprint === null) throw new Error("No blueprint bundled; run just build first");
const runtime = await mandateRuntime();
const deployment = loadDeployment();
if (!deployment) throw new Error("No mandate-deployment.json");

const wallet = new MandateWallet({
  provider: runtime.provider,
  network: runtime.network,
  blueprint: bundledBlueprint,
  deployment,
});

const caps = {
  ...deployment.caps,
  perTxCap: 5_000_000,
  windowCap: 5_000_000,
  recipientCaps: deployment.caps.recipientCaps.map((r) => ({ ...r, cap: 5_000_000 })),
};
// A previous restore run may have landed its transaction before a VM
// restart killed it ahead of saveDeployment. Probe the live datum: if
// the 5 tADA mandate_cap is already registered, skip the transaction
// and only repair the local records.
const networkId = wallet.scripts.walletAddress.startsWith("addr_test") ? 0 : 1;
const caps5Hash = deriveScripts({ ...deployment, caps }, bundledBlueprint, networkId).mandateHash;
const utxo = await wallet.walletUtxo();
if (!utxo) throw new Error("wallet UTxO missing");
const registered = decodeWalletSpenders(utxo).map((s) => s.scriptHash);
console.log(`wallet UTxO ${utxo.input.txHash}#${utxo.input.outputIndex}; registered: ${registered.join(", ")}`);
let next = { ...deployment, caps };
if (registered.includes(caps5Hash)) {
  console.log("caps already 5 tADA on chain; repairing local records only");
} else {
  const builtResult = await wallet.updateCaps(runtime.adminWallet, caps);
  const tx = await submitAndWait(runtime.provider, builtResult.built);
  next = builtResult.deployment;
  console.log(`caps restored to 5 tADA: ${tx}`);
}
saveDeployment(next);

const agentHash = deserializeAddress(runtime.agentAddress).pubKeyHash;
const adminHash = deserializeAddress(runtime.adminAddress).pubKeyHash;
const payeeHash = deserializeAddress(runtime.payeeAddress).pubKeyHash;
// Scripts for the restored (5 tADA) deployment, not the pre-restore one
// the wallet object was constructed with.
const scripts = deriveScripts(next, bundledBlueprint, networkId);
const doc = {
  network: process.env.CARDANO_NETWORK ?? "preprod",
  walletAddress: scripts.walletAddress,
  walletPolicyId: scripts.walletPolicy,
  walletTokenName: scripts.walletUnit.slice(scripts.walletPolicy.length),
  mandateScriptHash: scripts.mandateHash,
  allowListScriptHash: scripts.allowListHash,
  settingsAddress: scripts.settingsAddress,
  adminKeyHash: adminHash,
  agentKeyHash: agentHash,
  payeeAddress: runtime.payeeAddress,
  caps: {
    perTxCap: caps.perTxCap,
    windowMs: caps.windowMs,
    windowCap: caps.windowCap,
    recipientCaps: caps.recipientCaps.map((r) => ({
      recipientKeyHash: r.recipient.kind === "key" ? r.recipient.hash : payeeHash,
      cap: r.cap,
    })),
  },
  explorerTxBase: "https://preprod.cardanoscan.io/transaction/",
};
writeFileSync("../frontend/deployment.json", JSON.stringify(doc, null, 2) + "\n");
console.log("frontend/deployment.json rewritten");
