// End-to-end Mandate test against a real local devnet (Yaci DevKit):
// launch settings, mint the wallet, fund it, then run the adversary table
// with the attacker holding the agent's real key. Gated like the gift-card
// integration test: runs only when INDEXER_URL is set and the blueprint is
// bundled, so `just test` stays green with no devnet.
//
// Devnet mandate: per-tx 5, window cap 5, payee sub-cap 5 (tADA), 60s
// window so the boundary attack (A2b) runs inside the test.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { adversaryTable, runAdversary } from "./adversary.js";
import { bundledBlueprint, hasBundledBlueprint } from "./contract.js";
import {
  launchMandateSettings,
  MandateWallet,
  type MandateCaps,
  type MandateDeployment,
} from "./mandate.js";
import { resolveNetwork, waitForTx } from "./node.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const TADA = 1_000_000;
const WINDOW_MS = 60_000;

function caps(capTada: number, payeeAddress: string): MandateCaps {
  const { pubKeyHash } = deserializeAddress(payeeAddress);
  if (!pubKeyHash) throw new Error("payee has no payment key hash");
  return {
    perTxCap: capTada * TADA,
    windowMs: WINDOW_MS,
    windowCap: capTada * TADA,
    recipientCaps: [{ recipient: { kind: "key", hash: pubKeyHash }, cap: capTada * TADA }],
    allowedAddresses: [payeeAddress],
  };
}

async function brewedWallet(provider: YaciProvider): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10");
  await provider.addressTopup(address, "10000");
  await provider.addressTopup(address, "10000");
  return wallet;
}

(canRun ? describe : describe.skip)("Mandate on a Yaci devnet", () => {
  it("refuses every attack while legitimate payments land", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const blueprint = bundledBlueprint;
    if (!blueprint) throw new Error("blueprint missing");

    const adminWallet = await brewedWallet(provider);
    const agentWallet = await brewedWallet(provider);
    const payeeWallet = await brewedWallet(provider);
    const strangerWallet = await brewedWallet(provider);

    const adminAddress = await adminWallet.getChangeAddress();
    const agentAddress = await agentWallet.getChangeAddress();
    const payeeAddress = await payeeWallet.getChangeAddress();
    const strangerAddress = await strangerWallet.getChangeAddress();

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    const submitAndWait = async (built: {
      sign: () => Promise<unknown>;
      submit: () => Promise<unknown>;
      txHash: string;
    }): Promise<string> => {
      await built.sign();
      // BuiltTx.submit() returns the BuiltTx itself; the hash is
      // built.txHash. Retryable submit failures resubmit the same bytes.
      for (let attempt = 0; ; attempt++) {
        try {
          await built.submit();
          break;
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          const retryable =
            text.includes("MempoolTxTooSlow") ||
            (error as { retryable?: unknown })?.retryable === true;
          if (!retryable || attempt >= 5) throw error;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      await waitForTx(provider, built.txHash);
      return built.txHash;
    };

    const adminHash = deserializeAddress(adminAddress).pubKeyHash!;
    const agentHash = deserializeAddress(agentAddress).pubKeyHash!;

    const settings = await launchMandateSettings({
      provider,
      network,
      blueprint,
      wallet: adminWallet,
      members: [agentHash, adminHash],
      threshold: 1,
    });
    await submitAndWait(settings.built);

    const adminUtxos = await provider.fetchAddressUTxOs(adminAddress);
    const seed = adminUtxos[0];
    if (!seed) throw new Error("admin has no seed UTxO");

    const deployment: MandateDeployment = {
      settingsSeedUtxo: settings.seedUtxo,
      walletSeedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      settingsAuthKeyHash: settings.authKeyHash,
      admin: { kind: "key", hash: adminHash },
      members: [agentHash, adminHash],
      threshold: 1,
      caps: caps(5, payeeAddress),
    };

    const wallet = new MandateWallet({ provider, network, blueprint, deployment });
    await submitAndWait(await wallet.mint(adminWallet));
    await submitAndWait(await wallet.deposit(adminWallet, 100n * BigInt(TADA)));

    const rows = await runAdversary({
      wallet,
      agentWallet,
      adminWallet,
      payeeAddress,
      strangerAddress,
      submitAndWait: (built) => submitAndWait(built),
      loweredCaps: caps(2, payeeAddress),
      raisedCaps: caps(10, payeeAddress),
      rebuildWallet: (newCaps) =>
        new MandateWallet({
          provider,
          network,
          blueprint,
          deployment: { ...deployment, caps: newCaps },
        }),
    });

    console.log(adversaryTable(rows));
    for (const r of rows) {
      expect(r.result, `${r.id}: ${r.evidence}`).toBe(
        r.expected === "lands" ? "landed" : "refused",
      );
    }
  }, 600_000);
});
