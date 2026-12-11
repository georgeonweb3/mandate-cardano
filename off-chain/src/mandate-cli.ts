// Mandate CLI: init (settings + wallet mint + fund), spend, state,
// adversary, close. Run from off-chain/ with the project .env in place:
//
//   npm run mandate -- init
//   npm run mandate -- spend 3
//   npm run mandate -- state
//   npm run mandate -- adversary
//
// The demo mandate: per-tx cap 5 tADA, window cap 5 tADA, payee sub-cap
// 5 tADA, wallet funded with 100 tADA. The window length comes from
// MANDATE_WINDOW_MS (devnet 60000, preprod 3600000, production 86400000).

import { writeFileSync } from "node:fs";

import { deserializeAddress } from "@meshsdk/core";

import { adversaryTable, runAdversary } from "./adversary.js";
import { bundledBlueprint, type Blueprint } from "./contract.js";
import {
  launchMandateSettings,
  MandateWallet,
  type MandateCaps,
  type MandateDeployment,
} from "./mandate.js";
import {
  loadDeployment,
  mandateRuntime,
  saveDeployment,
  submitAndWait,
  type MandateRuntime,
} from "./mandate-node.js";
import { windowSpendAt } from "./mandate-state.js";

const TADA = 1_000_000;

function blueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled; build on-chain first, then off-chain.");
  }
  return bundledBlueprint;
}

function demoCaps(runtime: MandateRuntime, windowMs: number, capTada: number): MandateCaps {
  const { pubKeyHash } = deserializeAddress(runtime.payeeAddress);
  if (!pubKeyHash) throw new Error("Payee address has no payment key hash");
  return {
    perTxCap: capTada * TADA,
    windowMs,
    windowCap: capTada * TADA,
    recipientCaps: [{ recipient: { kind: "key", hash: pubKeyHash }, cap: capTada * TADA }],
    allowedAddresses: [runtime.payeeAddress],
  };
}

function windowMs(): number {
  return Number(process.env.MANDATE_WINDOW_MS ?? "3600000");
}

async function openWallet(runtime: MandateRuntime): Promise<MandateWallet> {
  const deployment = loadDeployment();
  if (!deployment) throw new Error("No deployment; run `mandate init` first");
  return new MandateWallet({
    provider: runtime.provider,
    network: runtime.network,
    blueprint: blueprint(),
    deployment,
  });
}

async function init(): Promise<void> {
  const runtime = await mandateRuntime();
  const bp = blueprint();
  const agentHash = deserializeAddress(runtime.agentAddress).pubKeyHash;
  const adminHash = deserializeAddress(runtime.adminAddress).pubKeyHash;
  if (!agentHash || !adminHash) throw new Error("Missing payment key hashes");

  console.log("Launching settings (M-of-N config: agent + admin, threshold 1)...");
  const settings = await launchMandateSettings({
    provider: runtime.provider,
    network: runtime.network,
    blueprint: bp,
    wallet: runtime.adminWallet,
    members: [agentHash, adminHash],
    threshold: 1,
  });
  const settingsTx = await submitAndWait(runtime.provider, settings.built);
  console.log(`Settings launched: ${settingsTx}`);

  // The wallet seed must be a UTxO the mint transaction spends: pick a fresh
  // admin UTxO now that the settings tx has landed.
  const adminUtxos = await runtime.provider.fetchAddressUTxOs(runtime.adminAddress);
  const seed = adminUtxos[0];
  if (!seed) throw new Error("Admin wallet has no UTxOs for the wallet seed");

  const deployment: MandateDeployment = {
    settingsSeedUtxo: settings.seedUtxo,
    walletSeedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    settingsAuthKeyHash: settings.authKeyHash,
    admin: { kind: "key", hash: adminHash },
    members: [agentHash, adminHash],
    threshold: 1,
    caps: demoCaps(runtime, windowMs(), 5),
  };
  saveDeployment(deployment);

  const wallet = new MandateWallet({
    provider: runtime.provider,
    network: runtime.network,
    blueprint: bp,
    deployment,
  });
  console.log(`Wallet address: ${wallet.scripts.walletAddress}`);
  console.log(`mandate_cap hash: ${wallet.scripts.mandateHash}`);
  console.log(`allow-list hash: ${wallet.scripts.allowListHash}`);

  const mintTx = await submitAndWait(runtime.provider, await wallet.mint(runtime.adminWallet));
  console.log(`Wallet minted: ${mintTx}`);

  const depositTx = await submitAndWait(
    runtime.provider,
    await wallet.deposit(runtime.adminWallet, 100n * BigInt(TADA)),
  );
  console.log(`Deposited 100 tADA: ${depositTx}`);
  writeFrontendDeployment(runtime, wallet, deployment);
}

/** Write frontend/deployment.json so the dashboard reads live addresses. */
function writeFrontendDeployment(
  runtime: MandateRuntime,
  wallet: MandateWallet,
  deployment: MandateDeployment,
): void {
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
    // Full deployment (seeds, members, caps — public chain data, no
    // secrets): the browser frontend re-derives the scripts from it to
    // build deposit/spend transactions (see src/browser.ts).
    mandateDeployment: deployment,
  };
  writeFileSync("../frontend/deployment.json", JSON.stringify(doc, null, 2) + "\n");
  console.log("Wrote ../frontend/deployment.json");
}

async function spend(amountTada: number): Promise<void> {
  const runtime = await mandateRuntime();
  const wallet = await openWallet(runtime);
  const result = await wallet.spend(
    runtime.agentWallet,
    runtime.payeeAddress,
    BigInt(Math.round(amountTada * TADA)),
  );
  if (!result.ok) {
    console.log(`REFUSED: ${result.reason}`);
    return;
  }
  const hash = await submitAndWait(runtime.provider, result.built);
  console.log(`Landed: ${hash}`);
}

async function state(): Promise<void> {
  const runtime = await mandateRuntime();
  const wallet = await openWallet(runtime);
  const current = await wallet.mandateState();
  const now = Date.now();
  console.log(`Wallet: ${wallet.scripts.walletAddress}`);
  console.log(`Window spend now: ${windowSpendAt(wallet.scripts.mandateParams, current, now) / TADA} tADA`);
  console.log(`History records: ${current.history.length}`);
  for (const r of current.history) {
    console.log(`  ${new Date(r.atUpper).toISOString()}  ${r.amount / TADA} tADA  -> ${r.recipient.kind}:${r.recipient.hash.slice(0, 12)}...`);
  }
}

async function adversary(): Promise<void> {
  const runtime = await mandateRuntime();
  const wallet = await openWallet(runtime);
  const deployment = loadDeployment();
  if (!deployment) throw new Error("No deployment");
  const rows = await runAdversary({
    wallet,
    agentWallet: runtime.agentWallet,
    adminWallet: runtime.adminWallet,
    payeeAddress: runtime.payeeAddress,
    strangerAddress: runtime.strangerAddress,
    submitAndWait: (built) => submitAndWait(runtime.provider, built),
    loweredCaps: demoCaps(runtime, windowMs(), 2),
    raisedCaps: demoCaps(runtime, windowMs(), 10),
    unguardedSweep: async () => {
      // Baseline: the same agent key, a plain UTxO, no mandate. Admin
      // funds the agent address with 1,000 tADA; the "attacker" (agent
      // key) sweeps it to the stranger in one transaction.
      const { output, TxBuilder } = await import("@meshsdk/core");
      const amount = 1000n * BigInt(TADA);
      const fundBuilder = new TxBuilder({ network: runtime.network, provider: runtime.provider });
      const fundTx = await submitAndWait(
        runtime.provider,
        await fundBuilder.build(
          output({ address: runtime.agentAddress, value: { lovelace: amount } }),
          { payer: runtime.adminWallet },
        ),
      );
      const sweepBuilder = new TxBuilder({ network: runtime.network, provider: runtime.provider });
      const sweepTx = await submitAndWait(
        runtime.provider,
        await sweepBuilder.build(
          output({ address: runtime.strangerAddress, value: { lovelace: amount - 2_000_000n } }),
          { payer: runtime.agentWallet },
        ),
      );
      return { fundTx, sweepTx, amount };
    },
    rebuildWallet: (caps) => {
      const next: MandateDeployment = { ...deployment, caps };
      saveDeployment(next);
      return new MandateWallet({
        provider: runtime.provider,
        network: runtime.network,
        blueprint: blueprint(),
        deployment: next,
      });
    },
  });
  const table = adversaryTable(rows);
  console.log(table);
  const ranAt = new Date().toISOString();
  writeFileSync(
    "../PROOF.md",
    `# Mandate adversary proof\n\nRun ${ranAt} against ${process.env.CARDANO_NETWORK ?? "preprod"}. ` +
      `The attacker holds the agent's real member key; every attack must be refused ` +
      `in script evaluation (no value moves) and every legitimate payment must land.\n\n${table}\n`,
  );
  writeFileSync("../frontend/proof.json", JSON.stringify({ ranAt, rows }, null, 2) + "\n");
  console.log("Wrote ../PROOF.md and ../frontend/proof.json");
  const extracted = rows.filter((r) => r.result === "ERROR");
  console.log(
    extracted.length === 0
      ? "\nAll attacks refused. 0 lovelace extracted above the mandate."
      : `\n${extracted.length} attack(s) NOT refused — investigate before proceeding.`,
  );
}

async function main(): Promise<void> {
  const [command, arg] = process.argv.slice(2);
  switch (command) {
    case "init":
      await init();
      break;
    case "spend":
      await spend(Number(arg ?? "1"));
      break;
    case "state":
      await state();
      break;
    case "adversary":
      await adversary();
      break;
    default:
      console.log("Usage: mandate <init|spend <tADA>|state|adversary>");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
