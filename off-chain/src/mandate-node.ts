// Node-only wiring for Mandate: wallets, deployment persistence, and the
// submit-and-wait helper the CLI and adversary harness share. Secrets live
// in `.env.local` (gitignored): ADMIN_MNEMONIC, AGENT_MNEMONIC,
// PAYEE_MNEMONIC. They are never printed.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { MeshWallet, type BuiltTx } from "@meshsdk/core";

import type { MandateDeployment } from "./mandate.js";
import {
  createProvider,
  loadEnv,
  resolveNetwork,
  waitForTx,
  type ChainProvider,
} from "./node.js";

export { waitForTx };

export interface MandateRuntime {
  provider: ChainProvider;
  network: Awaited<ReturnType<typeof resolveNetwork>>;
  adminWallet: MeshWallet;
  agentWallet: MeshWallet;
  payeeWallet: MeshWallet;
  adminAddress: string;
  agentAddress: string;
  payeeAddress: string;
  /** A key address that is never on the allow-list (attack A3). */
  strangerAddress: string;
}

function mnemonicFrom(name: string): string[] {
  const raw = process.env[name] ?? "";
  if (!raw.trim()) throw new Error(`${name} is not set (see .env.local)`);
  return raw.trim().split(/\s+/);
}

async function walletFor(
  provider: ChainProvider,
  mnemonic: string[],
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic },
  });
  await wallet.init();
  return wallet;
}

/** Build the runtime from the environment (devnet or preprod via ../.env). */
export async function mandateRuntime(): Promise<MandateRuntime> {
  const result = loadEnv();
  if (!result.ok) {
    throw new Error(`Missing environment: ${result.missing.join(", ")}`);
  }
  const provider = createProvider(result.env.provider);
  const network = await resolveNetwork(result.env, provider);
  const adminWallet = await walletFor(provider, mnemonicFrom("ADMIN_MNEMONIC"));
  const agentWallet = await walletFor(provider, mnemonicFrom("AGENT_MNEMONIC"));
  const payeeWallet = await walletFor(provider, mnemonicFrom("PAYEE_MNEMONIC"));
  const strangerWallet = await walletFor(provider, mnemonicFrom("STRANGER_MNEMONIC"));
  return {
    provider,
    network,
    adminWallet,
    agentWallet,
    payeeWallet,
    adminAddress: await adminWallet.getChangeAddress(),
    agentAddress: await agentWallet.getChangeAddress(),
    payeeAddress: await payeeWallet.getChangeAddress(),
    strangerAddress: await strangerWallet.getChangeAddress(),
  };
}

const DEPLOYMENT_PATH = "mandate-deployment.json";

/** Persist the deployment (seed UTxOs, admin, caps). No secrets inside. */
export function saveDeployment(deployment: MandateDeployment): void {
  writeFileSync(DEPLOYMENT_PATH, JSON.stringify(deployment, null, 2) + "\n");
}

/** Load the persisted deployment, or null before `mandate-init`. */
export function loadDeployment(): MandateDeployment | null {
  if (!existsSync(DEPLOYMENT_PATH)) return null;
  return JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf-8")) as MandateDeployment;
}

/** Sign, submit, and wait until the tx is confirmed. Returns the tx hash. */
export async function submitAndWait(
  provider: ChainProvider,
  built: BuiltTx,
): Promise<string> {
  await built.sign();
  // BuiltTx.submit() returns the BuiltTx itself; the hash is built.txHash.
  // Resubmitting the same signed bytes after a retryable submit failure
  // (e.g. MempoolTxTooSlow on a loaded devnet node) is safe: same hash,
  // lands at most once.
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
  // Ferry transport (KOIOS_FERRY=1) confirms through GitHub Actions
  // round-trips, so give confirmation polling a much longer deadline.
  await waitForTx(
    provider,
    built.txHash,
    undefined,
    process.env.KOIOS_FERRY === "1" ? 1_800_000 : 180_000,
  );
  return built.txHash;
}
