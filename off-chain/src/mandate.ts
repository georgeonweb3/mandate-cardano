// Mandate: an agent spend guard composed on the ContractsLibrary Smart
// Wallet.
//
// The wallet's base rule is M-of-N over its members (read from a Settings
// UTxO). Two delegated withdraw-0 spender scripts narrow what a member
// signature can actually do:
//
//   - `mandate_cap` (ours, on-chain/validators/mandate_cap.ak): per-tx cap,
//     true rolling-window cap, and per-recipient rolling sub-caps, with the
//     spend history carried in the wallet datum.
//   - `full_recipient_allow_list` (library): payouts only to listed
//     addresses.
//
// The agent holds a real member key. Every spend still has to pass both
// scripts, so a compromised agent key cannot move more than the mandate
// allows — the refusal happens in script evaluation, before any value
// moves. The admin reconfigures by swapping script instances through
// `UpdatePermissions` (caps are compile-time parameters).

import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  networkConfig,
  type NetworkInput,
  type PlutusScript,
  resolveScriptHash,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  type Credential,
  fullRecipientAllowListScript,
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletCloseParts,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  walletUpdatePermissionsParts,
  type WalletDatum,
} from "@contracts-library/meshjs";

import { findValidator, type Blueprint } from "./contract.js";
import {
  computeNextState,
  initialMandateState,
  type MandateParams,
  type MandateState,
  mandateParamsToData,
  mandateStateFromPlutus,
  mandateStateToData,
} from "./mandate-state.js";
import { chainTime } from "./settings.js";

export type MandateProvider = IFetcher & ISubmitter;

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Asset name of the wallet's identifying NFT. */
export const WALLET_TOKEN_NAME = stringToHex("mandate-wallet");

/** Canonical `Data` for stateless delegated scripts (library convention). */
export const STATELESS_DATA: Data = 0;

/** The mandate parameters an admin chooses (wallet fields are derived). */
export interface MandateCaps {
  perTxCap: number;
  windowMs: number;
  windowCap: number;
  recipientCaps: Array<{ recipient: Credential; cap: number }>;
  /** Full bech32 addresses the allow-list script permits as payees. */
  allowedAddresses: string[];
}

/** Everything needed to re-derive a Mandate deployment. Persist it. */
export interface MandateDeployment {
  settingsSeedUtxo: { txHash: string; outputIndex: number };
  walletSeedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose/apply settings changes. */
  settingsAuthKeyHash: string;
  /** The wallet admin credential (key in the demo; multisig in production). */
  admin: Credential;
  /** Member key hashes for the base M-of-N rule. */
  members: string[];
  threshold: number;
  caps: MandateCaps;
}

export interface MandateInput {
  provider: MandateProvider;
  network: NetworkInput;
  /** The bundled on-chain blueprint (carries `mandate_cap`). */
  blueprint: Blueprint;
}

function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`No payment key hash in ${address}`);
  return pubKeyHash;
}

function paymentCredential(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (scriptHash) return { kind: "script", hash: scriptHash };
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  throw new Error(`No payment credential in ${address}`);
}

function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? "0");
}

/**
 * The minimum fee a `FEE_TOO_LOW` build error carries, or null when the
 * error is anything else (a script refusal must never be retried as a fee
 * problem).
 */
function feeTooLowMinimum(error: unknown): bigint | null {
  const e = error as {
    code?: unknown;
    details?: { minFee?: unknown };
    message?: unknown;
  };
  if (e?.code === "FEE_TOO_LOW") {
    const minFee = e.details?.minFee;
    if (typeof minFee === "bigint") return minFee;
    if (typeof minFee === "number") return BigInt(minFee);
    if (typeof minFee === "string" && /^\d+$/.test(minFee)) return BigInt(minFee);
  }
  const text = `${typeof e?.message === "string" ? e.message : ""} ${JSON.stringify(e?.details ?? "")}`;
  if (!text.includes("FEE_TOO_LOW")) return null;
  const match = text.match(/minFee\D+(\d+)/);
  return match ? BigInt(match[1]) : null;
}

/** The parameterized `mandate_cap` script for one wallet + cap set. */
export function mandateCapScript(
  blueprint: Blueprint,
  params: MandateParams,
): PlutusScript {
  const code = findValidator(blueprint, "mandate_cap.withdraw");
  return {
    code: applyParamsToScript(code, mandateParamsToData(params), "Mesh"),
    version: LANGUAGE_VERSION,
  };
}

/** Derived scripts and addresses for a deployment. */
export interface MandateScripts {
  settingsScript: PlutusScript;
  settingsPolicy: string;
  settingsAddress: string;
  walletScript: PlutusScript;
  walletPolicy: string;
  walletAddress: string;
  walletUnit: string;
  walletCredential: Credential;
  mandateParams: MandateParams;
  mandateScript: PlutusScript;
  mandateHash: string;
  allowListScript: PlutusScript;
  allowListHash: string;
}

export function deriveScripts(
  deployment: MandateDeployment,
  blueprint: Blueprint,
  networkId: 0 | 1,
): MandateScripts {
  const settings = settingsScript({
    seedUtxo: deployment.settingsSeedUtxo,
    proposeAuth: { kind: "key", hash: deployment.settingsAuthKeyHash },
    applyAuth: { kind: "key", hash: deployment.settingsAuthKeyHash },
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);
  const wallet = smartWalletScript({
    seedUtxo: deployment.walletSeedUtxo,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: deployment.admin,
  });
  const walletPolicy = resolveScriptHash(wallet.code, wallet.version);
  const walletCredential: Credential = { kind: "script", hash: walletPolicy };
  const mandateParams: MandateParams = {
    wallet: walletCredential,
    walletTokenName: WALLET_TOKEN_NAME,
    perTxCap: deployment.caps.perTxCap,
    windowMs: deployment.caps.windowMs,
    windowCap: deployment.caps.windowCap,
    recipientCaps: deployment.caps.recipientCaps,
  };
  const mandate = mandateCapScript(blueprint, mandateParams);
  const allowList = fullRecipientAllowListScript({
    wallet: walletCredential,
    walletTokenName: WALLET_TOKEN_NAME,
    allowed: deployment.caps.allowedAddresses,
  });
  return {
    settingsScript: settings,
    settingsPolicy,
    settingsAddress: settingsScriptAddress(settings, networkId),
    walletScript: wallet,
    walletPolicy,
    walletAddress: smartWalletScriptAddress(wallet, networkId),
    walletUnit: walletPolicy + WALLET_TOKEN_NAME,
    walletCredential,
    mandateParams,
    mandateScript: mandate,
    mandateHash: resolveScriptHash(mandate.code, mandate.version),
    allowListScript: allowList,
    allowListHash: resolveScriptHash(allowList.code, allowList.version),
  };
}

/** Launch the Settings instance holding the wallet's M-of-N config. */
export async function launchMandateSettings(
  input: MandateInput & { wallet: TxWallet; members: string[]; threshold: number },
): Promise<{ built: BuiltTx; seedUtxo: { txHash: string; outputIndex: number }; authKeyHash: string }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const authKeyHash = paymentKeyHash(changeAddress);
  const seedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  const script = settingsScript({
    seedUtxo,
    proposeAuth: { kind: "key", hash: authKeyHash },
    applyAuth: { kind: "key", hash: authKeyHash },
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: walletConfigToData({
        members: input.members,
        threshold: input.threshold,
      }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, seedUtxo, authKeyHash };
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  bytes?: string;
  map?: Array<{ k: PlutusJson; v: PlutusJson }>;
};

/** Decode the wallet datum's spender entries from a wallet UTxO. */
export function decodeWalletSpenders(
  utxo: UTxO,
): Array<{ scriptHash: string; data: unknown }> {
  const hex = utxo.output.plutusData;
  if (!hex) throw new Error("Wallet UTxO has no inline datum");
  const datum = deserializeDatum(hex) as PlutusJson;
  const spenders = datum.fields?.[0]?.map ?? [];
  return spenders.map((entry) => ({
    scriptHash: entry.k.bytes ?? "",
    data: entry.v,
  }));
}

/** A Mandate wallet: read it, deposit, spend, reconfigure, close. */
export class MandateWallet {
  readonly scripts: MandateScripts;
  private readonly input: MandateInput;
  private readonly deployment: MandateDeployment;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;

  constructor(input: MandateInput & { deployment: MandateDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.scripts = deriveScripts(input.deployment, input.blueprint, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The wallet UTxO (NFT-bearing), or undefined before mint. */
  async walletUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.scripts.walletAddress,
      this.scripts.walletUnit,
    );
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  /** The Settings UTxO the wallet reads its M-of-N config from. */
  async settingsUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.scripts.settingsAddress,
      this.scripts.settingsPolicy + SETTINGS_TOKEN_NAME,
    );
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  /** The current mandate state from the wallet datum. */
  async mandateState(): Promise<MandateState> {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const entry = decodeWalletSpenders(utxo).find(
      (s) => s.scriptHash === this.scripts.mandateHash,
    );
    if (!entry) throw new Error("mandate_cap entry missing from wallet datum");
    return mandateStateFromPlutus(entry.data);
  }

  private initialDatum(): WalletDatum {
    return {
      spenders: [
        {
          scriptHash: this.scripts.mandateHash,
          data: mandateStateToData(initialMandateState()),
        },
        { scriptHash: this.scripts.allowListHash, data: STATELESS_DATA },
      ],
      depositors: [],
    };
  }

  /** Mint the wallet NFT and publish both spender scripts. Admin pays. */
  async mint(adminWallet: TxWallet): Promise<BuiltTx> {
    const { utxos } = await this.builder.readPayer(adminWallet);
    const seed = utxos.find(
      (u) =>
        u.txHash === this.deployment.walletSeedUtxo.txHash &&
        u.outputIndex === this.deployment.walletSeedUtxo.outputIndex,
    );
    if (!seed) throw new Error("Wallet seed UTxO not found in admin wallet");
    const parts = walletMintParts({
      script: this.scripts.walletScript,
      walletTokenName: WALLET_TOKEN_NAME,
      seedUtxo: toMeshUtxo(seed),
      datum: this.initialDatum(),
      admin: this.deployment.admin,
      registerScripts: [this.scripts.mandateScript, this.scripts.allowListScript],
      networkId: this.networkId,
    });
    return this.builder.build(parts, { payer: adminWallet });
  }

  /** Deposit lovelace into the wallet. The depositor pays the fee. */
  async deposit(wallet: TxWallet, lovelace: bigint): Promise<BuiltTx> {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const state = await this.mandateState();
    const parts = walletDepositParts({
      script: this.scripts.walletScript,
      walletUtxo: utxo,
      datum: {
        spenders: [
          { scriptHash: this.scripts.mandateHash, data: mandateStateToData(state) },
          { scriptHash: this.scripts.allowListHash, data: STATELESS_DATA },
        ],
        depositors: [],
      },
      deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
    });
    return this.builder.build(parts, { payer: wallet });
  }

  /**
   * Build a spend. Returns the built tx, or a refusal with the reason the
   * mandate (or script evaluation) rejected it. Refusals are the product:
   * the transaction never lands, so no value moves.
   */
  async spend(
    agentWallet: TxWallet,
    payoutAddress: string,
    lovelace: bigint,
  ): Promise<
    | { ok: true; built: BuiltTx; next: MandateState }
    | { ok: false; reason: string }
  > {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const settings = await this.settingsUtxo();
    if (!settings) throw new Error("Settings UTxO not found");
    const state = await this.mandateState();
    const { changeAddress } = await this.builder.readPayer(agentWallet);
    const agentKeyHash = paymentKeyHash(changeAddress);

    const now = await chainTime(this.input.provider);
    // Align bounds to whole seconds (slot boundaries on preprod/devnet) so
    // the validity upper the validator sees equals the one we charge.
    const lower = Math.floor(now / 1000) * 1000;
    const span = Math.min(300_000, this.scripts.mandateParams.windowMs);
    const upper = lower + span;

    const payout = Number(lovelace);
    const walletLovelace = lovelaceOf(utxo);
    if (walletLovelace < lovelace) {
      return { ok: false, reason: "payout exceeds wallet balance" };
    }

    // The wallet pays its own fee: the continuation is reduced by the fee,
    // so the builder never needs a payer input for value and no change
    // output to the agent appears (the allowlist would refuse it, and the
    // mandate charges the fee as spend — the fee bucket record). The fee is
    // pinned in the build options so the balance is exact from the first
    // pass; if the pin is below the transaction's minimum fee the builder
    // says so (FEE_TOO_LOW, carrying the minimum) and we retry at it.
    let fee = 650_000n;
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = computeNextState(this.scripts.mandateParams, state, {
        lower,
        upper,
        txSpend: payout + Number(fee),
        payouts: [
          { recipient: paymentCredential(payoutAddress), amount: payout },
        ],
      });
      if (!result.ok) return { ok: false, reason: result.reason };

      const change = walletLovelace - lovelace - fee;
      if (change < 0n) {
        return { ok: false, reason: "payout plus fee exceeds wallet balance" };
      }
      const parts = walletSpendParts({
        script: this.scripts.walletScript,
        walletUtxo: utxo,
        settingsUtxo: settings,
        datum: {
          spenders: [
            {
              scriptHash: this.scripts.mandateHash,
              data: mandateStateToData(result.next),
            },
            { scriptHash: this.scripts.allowListHash, data: STATELESS_DATA },
          ],
          depositors: [],
        },
        payoutAddress,
        payoutAmount: [{ unit: "lovelace", quantity: lovelace.toString() }],
        changeAmount: [
          { unit: "lovelace", quantity: change.toString() },
          { unit: this.scripts.walletUnit, quantity: "1" },
        ],
        signers: [agentKeyHash],
        spenderScripts: [
          this.scripts.mandateScript,
          this.scripts.allowListScript,
        ],
        validFrom: lower,
        validUntil: upper,
      });
      try {
        const built = await this.builder.build(parts, {
          payer: agentWallet,
          fee,
        });
        return { ok: true, built, next: result.next };
      } catch (error) {
        const minFee = feeTooLowMinimum(error);
        if (minFee !== null && minFee > fee) {
          fee = minFee;
          continue;
        }
        return {
          ok: false,
          reason: `script evaluation refused: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    return { ok: false, reason: "fee did not settle while building the spend" };
  }

  /**
   * Build a spend with a caller-supplied continuation state, bypassing the
   * off-chain mirror. Exists for the adversary harness (attack A4: replay a
   * stale datum / forge the history). Honest flows use `spend`.
   */
  async spendRaw(
    agentWallet: TxWallet,
    payoutAddress: string,
    lovelace: bigint,
    claimedNext: MandateState,
  ): Promise<{ ok: true; built: BuiltTx } | { ok: false; reason: string }> {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const settings = await this.settingsUtxo();
    if (!settings) throw new Error("Settings UTxO not found");
    const { changeAddress } = await this.builder.readPayer(agentWallet);
    const agentKeyHash = paymentKeyHash(changeAddress);
    const now = await chainTime(this.input.provider);
    const lower = Math.floor(now / 1000) * 1000;
    const upper = lower + Math.min(300_000, this.scripts.mandateParams.windowMs);
    // Same wallet-pays-fee shape as `spend`, so the only thing wrong with
    // the transaction is the claimed state itself.
    let fee = 650_000n;
    for (let attempt = 0; attempt < 4; attempt++) {
      const change = lovelaceOf(utxo) - lovelace - fee;
      if (change < 0n) {
        return { ok: false, reason: "payout plus fee exceeds wallet balance" };
      }
      const parts = walletSpendParts({
        script: this.scripts.walletScript,
        walletUtxo: utxo,
        settingsUtxo: settings,
        datum: {
          spenders: [
            {
              scriptHash: this.scripts.mandateHash,
              data: mandateStateToData(claimedNext),
            },
            { scriptHash: this.scripts.allowListHash, data: STATELESS_DATA },
          ],
          depositors: [],
        },
        payoutAddress,
        payoutAmount: [{ unit: "lovelace", quantity: lovelace.toString() }],
        changeAmount: [
          { unit: "lovelace", quantity: change.toString() },
          { unit: this.scripts.walletUnit, quantity: "1" },
        ],
        signers: [agentKeyHash],
        spenderScripts: [
          this.scripts.mandateScript,
          this.scripts.allowListScript,
        ],
        validFrom: lower,
        validUntil: upper,
      });
      try {
        const built = await this.builder.build(parts, {
          payer: agentWallet,
          fee,
        });
        return { ok: true, built };
      } catch (error) {
        const minFee = feeTooLowMinimum(error);
        if (minFee !== null && minFee > fee) {
          fee = minFee;
          continue;
        }
        return {
          ok: false,
          reason: `script evaluation refused: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    return { ok: false, reason: "fee did not settle while building the spend" };
  }

  /**
   * Admin reconfiguration: swap in a new `mandate_cap` instance with new
   * caps. History resets (fresh script, fresh state); the new cap binds
   * from this transaction on. Returns the new deployment to persist.
   */
  async updateCaps(
    adminWallet: TxWallet,
    caps: MandateCaps,
  ): Promise<{ built: BuiltTx; deployment: MandateDeployment }> {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const newDeployment: MandateDeployment = { ...this.deployment, caps };
    const next = deriveScripts(newDeployment, this.input.blueprint, this.networkId);
    // Only scripts whose hash actually changed are (de)registered: an
    // unchanged script stays registered and listed, and re-registering it
    // would embed its bytes twice for nothing (the update tx is close to
    // the 16 KiB limit with two mandate_cap instances aboard).
    const registerScripts = [];
    const deregisterScripts = [];
    if (next.mandateHash !== this.scripts.mandateHash) {
      registerScripts.push(next.mandateScript);
      deregisterScripts.push(this.scripts.mandateScript);
    }
    if (next.allowListHash !== this.scripts.allowListHash) {
      registerScripts.push(next.allowListScript);
      deregisterScripts.push(this.scripts.allowListScript);
    }
    const parts = walletUpdatePermissionsParts({
      script: this.scripts.walletScript,
      walletUtxo: utxo,
      newDatum: {
        spenders: [
          {
            scriptHash: next.mandateHash,
            data: mandateStateToData(initialMandateState()),
          },
          { scriptHash: next.allowListHash, data: STATELESS_DATA },
        ],
        depositors: [],
      },
      admin: this.deployment.admin,
      registerScripts,
      deregisterScripts,
    });
    const built = await this.builder.build(parts, { payer: adminWallet });
    return { built, deployment: newDeployment };
  }

  /** Close the wallet: burn the NFT, unregister scripts. Admin only. */
  async close(adminWallet: TxWallet): Promise<BuiltTx> {
    const utxo = await this.walletUtxo();
    if (!utxo) throw new Error("Wallet not minted yet");
    const parts = walletCloseParts({
      script: this.scripts.walletScript,
      walletTokenName: WALLET_TOKEN_NAME,
      walletUtxo: utxo,
      admin: this.deployment.admin,
      deregisterScripts: [this.scripts.mandateScript, this.scripts.allowListScript],
    });
    return this.builder.build(parts, { payer: adminWallet });
  }
}
