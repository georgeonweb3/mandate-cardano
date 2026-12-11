// Browser (CIP-30) wiring for Mandate: connect a wallet extension, then
// deposit and spend through the exact MandateWallet builders the CLI uses.
//
// The wallet is a Mesh BrowserWallet, which satisfies the TxBuilder's
// wallet interface, so `MandateWallet.deposit` / `.spend` take it directly
// as the payer/signer: the transaction is built against the deployed
// preprod validators, the extension signs it, and the provider submits it.
// No keys ever touch this code — signing stays inside the extension.
//
// Roles are read from the deployment, not trusted from the UI: anyone may
// deposit; only a member key (agent or admin, the Settings M-of-N set) may
// spend, and even then both spender scripts must pass. A visitor wallet
// that tries to spend gets the same on-chain refusal the adversary proof
// documents — the UI disables the button, the validator is the authority.

import {
  BrowserWallet,
  deserializeAddress,
  type BuiltTx,
  type TxWallet,
} from "@meshsdk/core";

import { bundledBlueprint, type Blueprint } from "./contract.js";
import { KoiosCoreProvider, type KoiosNetwork } from "./koios-core.js";
import {
  MandateWallet,
  type MandateDeployment,
  type MandateProvider,
} from "./mandate.js";
import type { MandateState } from "./mandate-state.js";

/** CIP-30 network id for every testnet (preprod and preview share it). */
export const TESTNET_NETWORK_ID = 0;

/** One wallet extension found under `window.cardano`. */
export interface Cip30WalletInfo {
  /** The `window.cardano` key, e.g. "eternl" — what enable() takes. */
  id: string;
  name: string;
  icon?: string;
  apiVersion?: string;
}

type CardanoWindow = {
  cardano?: Record<string, unknown>;
};

function isWalletEntry(value: unknown): value is {
  enable: unknown;
  name?: unknown;
  icon?: unknown;
  apiVersion?: unknown;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { enable?: unknown }).enable === "function"
  );
}

/**
 * List the CIP-30 wallets installed in this browser. Pure over the given
 * window object so tests can pass a fake; defaults to the real window.
 */
export function listCip30Wallets(
  win: CardanoWindow = globalThis as CardanoWindow,
): Cip30WalletInfo[] {
  const cardano = win.cardano;
  if (!cardano || typeof cardano !== "object") return [];
  const wallets: Cip30WalletInfo[] = [];
  for (const [id, entry] of Object.entries(cardano)) {
    if (!isWalletEntry(entry)) continue;
    wallets.push({
      id,
      name: typeof entry.name === "string" && entry.name ? entry.name : id,
      icon: typeof entry.icon === "string" ? entry.icon : undefined,
      apiVersion:
        typeof entry.apiVersion === "string" ? entry.apiVersion : undefined,
    });
  }
  return wallets.sort((a, b) => a.name.localeCompare(b.name));
}

/** The slice of a connected wallet this module needs (BrowserWallet fits). */
export interface BrowserWalletLike {
  getChangeAddress(): Promise<string>;
  getNetworkId(): Promise<number>;
  getUtxos(): Promise<unknown[]>;
  signTx(tx: string, partialSign?: boolean, returnFullTx?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
  getLovelace?(): Promise<string>;
}

export type WalletRole = "agent" | "admin" | "payee" | "visitor";

export interface ConnectedWallet {
  walletId: string;
  /** The Mesh wallet object, usable directly as a TxBuilder payer/signer. */
  wallet: BrowserWalletLike & TxWallet;
  address: string;
  networkId: number;
  /** Payment key hash of the change address (null for script addresses). */
  keyHash: string | null;
  role: WalletRole;
  /** True when the connected key is in the Settings member set. */
  canSpend: boolean;
}

/** Payment key hash of an address, or null when it has none. */
export function paymentKeyHashOf(address: string): string | null {
  try {
    return deserializeAddress(address).pubKeyHash ?? null;
  } catch {
    return null;
  }
}

/** Which mandate role a payment key hash holds in this deployment. */
export function roleForKeyHash(
  deployment: MandateDeployment,
  keyHash: string | null,
  payeeKeyHash?: string | null,
): WalletRole {
  if (!keyHash) return "visitor";
  const hash = keyHash.toLowerCase();
  if (deployment.admin.kind === "key" && deployment.admin.hash.toLowerCase() === hash) {
    return "admin";
  }
  if (deployment.members.some((m) => m.toLowerCase() === hash)) return "agent";
  if (payeeKeyHash && payeeKeyHash.toLowerCase() === hash) return "payee";
  return "visitor";
}

/**
 * Connect a CIP-30 wallet by its `window.cardano` id. Refuses mainnet:
 * this frontend is wired to the preprod deployment, and a mainnet wallet
 * signing here could only produce transactions the preprod validators
 * never see. CIP-30 cannot tell preprod from preview (both are network
 * id 0), so the UI also tells the user to set the wallet to Preprod.
 *
 * `enable` is injectable for tests and for the Node proof harness, which
 * drives the same flow with a CIP-30-shaped adapter over a MeshWallet.
 */
export async function connectBrowserWallet(
  walletId: string,
  deployment: MandateDeployment,
  options: {
    payeeKeyHash?: string | null;
    enable?: (walletId: string) => Promise<BrowserWalletLike>;
  } = {},
): Promise<ConnectedWallet> {
  const enable =
    options.enable ??
    ((id: string) => BrowserWallet.enable(id) as Promise<BrowserWalletLike>);
  const wallet = await enable(walletId);
  const networkId = await wallet.getNetworkId();
  if (networkId !== TESTNET_NETWORK_ID) {
    throw new Error(
      `Wallet is on network id ${networkId} (mainnet). Switch the wallet to Preprod and reconnect — Mandate's demo deployment lives on Cardano preprod.`,
    );
  }
  const address = await wallet.getChangeAddress();
  const keyHash = paymentKeyHashOf(address);
  const role = roleForKeyHash(deployment, keyHash, options.payeeKeyHash);
  return {
    walletId,
    wallet: wallet as BrowserWalletLike & TxWallet,
    address,
    networkId,
    keyHash,
    role,
    canSpend: role === "agent" || role === "admin",
  };
}

/** The frontend's deployment.json shape (dashboard fields + full deployment). */
export interface FrontendDeployment {
  network: string;
  walletAddress: string;
  walletPolicyId: string;
  walletTokenName: string;
  mandateScriptHash: string;
  allowListScriptHash: string;
  settingsAddress: string;
  adminKeyHash: string;
  agentKeyHash: string;
  payeeAddress: string;
  caps: {
    perTxCap: number;
    windowMs: number;
    windowCap: number;
    recipientCaps: Array<{ recipientKeyHash: string; cap: number }>;
  };
  /** Full MandateDeployment: everything needed to re-derive the scripts. */
  mandateDeployment: MandateDeployment;
}

function requireField<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) {
    throw new Error(`deployment.json is missing ${name}`);
  }
  return value;
}

/**
 * Validate frontend/deployment.json and return the MandateDeployment the
 * builders need. Cross-checks the derived script hashes against the
 * dashboard fields so a stale deployment.json fails loudly instead of
 * building transactions for the wrong wallet.
 */
export function mandateDeploymentFromFrontend(
  json: FrontendDeployment,
  blueprint: Blueprint,
): MandateDeployment {
  const deployment = requireField(json.mandateDeployment, "mandateDeployment");
  requireField(deployment.settingsSeedUtxo, "mandateDeployment.settingsSeedUtxo");
  requireField(deployment.walletSeedUtxo, "mandateDeployment.walletSeedUtxo");
  requireField(deployment.caps?.allowedAddresses, "mandateDeployment.caps.allowedAddresses");
  const wallet = new MandateWallet({
    provider: new KoiosCoreProvider("preprod"),
    network: "preprod",
    blueprint,
    deployment,
  });
  if (wallet.scripts.walletAddress !== json.walletAddress) {
    throw new Error(
      `deployment.json walletAddress ${json.walletAddress} does not match the derived wallet ${wallet.scripts.walletAddress}`,
    );
  }
  if (wallet.scripts.mandateHash !== json.mandateScriptHash) {
    throw new Error(
      `deployment.json mandateScriptHash ${json.mandateScriptHash} does not match the derived mandate_cap ${wallet.scripts.mandateHash}`,
    );
  }
  if (wallet.scripts.allowListHash !== json.allowListScriptHash) {
    throw new Error(
      `deployment.json allowListScriptHash ${json.allowListScriptHash} does not match the derived allow-list ${wallet.scripts.allowListHash}`,
    );
  }
  return deployment;
}

export interface BrowserMandate {
  wallet: MandateWallet;
  provider: MandateProvider;
  deployment: MandateDeployment;
  frontend: FrontendDeployment;
  payeeKeyHash: string | null;
}

/** Build the Mandate wallet handle the browser flows run against. */
export function createBrowserMandate(
  frontend: FrontendDeployment,
  options: {
    provider?: MandateProvider;
    blueprint?: Blueprint;
    network?: KoiosNetwork;
  } = {},
): BrowserMandate {
  const blueprint = options.blueprint ?? bundledBlueprint;
  if (!blueprint) {
    throw new Error("No blueprint bundled; build on-chain first, then off-chain.");
  }
  const deployment = mandateDeploymentFromFrontend(frontend, blueprint);
  const provider =
    options.provider ?? new KoiosCoreProvider(options.network ?? "preprod");
  const wallet = new MandateWallet({
    provider,
    network: "preprod",
    blueprint,
    deployment,
  });
  return {
    wallet,
    provider,
    deployment,
    frontend,
    payeeKeyHash: paymentKeyHashOf(frontend.payeeAddress),
  };
}

/**
 * Sign a built transaction with the connected wallet and submit it.
 * Returns the tx hash once the submitter has taken the signed bytes;
 * callers poll `awaitInclusion` (or the explorer) for confirmation.
 */
export async function signAndSubmit(
  built: BuiltTx,
  connected: ConnectedWallet,
): Promise<string> {
  await built.sign({ signers: [connected.wallet] });
  if (!built.signedTx) {
    const missing = built.missing.map((k) => k.keyHash).join(", ");
    throw new Error(
      `Wallet did not provide every required signature (missing: ${missing || "unknown"}). ` +
        `The connected key must be a mandate member to spend.`,
    );
  }
  await built.submit();
  return built.txHash;
}

export type BrowserTxResult =
  | { ok: true; txHash: string; explorerUrl: string }
  | { ok: false; reason: string };

function explorerUrl(frontend: FrontendDeployment, txHash: string): string {
  return `https://preprod.cardanoscan.io/transaction/${txHash}`;
}

/**
 * Deposit lovelace from the connected wallet into the Mandate wallet.
 * Anyone may deposit; the depositor pays the fee. The wallet datum's
 * spend history is carried over unchanged.
 */
export async function browserDeposit(
  mandate: BrowserMandate,
  connected: ConnectedWallet,
  lovelace: bigint,
): Promise<BrowserTxResult> {
  if (lovelace <= 0n) return { ok: false, reason: "deposit amount must be above zero" };
  try {
    const built = await mandate.wallet.deposit(connected.wallet, lovelace);
    const txHash = await signAndSubmit(built, connected);
    return { ok: true, txHash, explorerUrl: explorerUrl(mandate.frontend, txHash) };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Spend from the Mandate wallet to the approved payee, signed by the
 * connected wallet. The off-chain mirror refuses out-of-mandate spends
 * before anything is signed; script evaluation refuses them again at
 * build time. Either way no value moves — the refusal is the product.
 */
export async function browserSpend(
  mandate: BrowserMandate,
  connected: ConnectedWallet,
  lovelace: bigint,
): Promise<BrowserTxResult & { next?: MandateState }> {
  if (lovelace <= 0n) return { ok: false, reason: "spend amount must be above zero" };
  if (!connected.canSpend) {
    return {
      ok: false,
      reason:
        "connected wallet is not a mandate member (agent/admin key required to spend; deposits are open to anyone)",
    };
  }
  try {
    const result = await mandate.wallet.spend(
      connected.wallet,
      mandate.frontend.payeeAddress,
      lovelace,
    );
    if (!result.ok) return { ok: false, reason: result.reason };
    const txHash = await signAndSubmit(result.built, connected);
    return {
      ok: true,
      txHash,
      explorerUrl: explorerUrl(mandate.frontend, txHash),
      next: result.next,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
