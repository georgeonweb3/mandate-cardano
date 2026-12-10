// A Koios provider over Node's native fetch.
//
// Why not MeshJS's own KoiosProvider? Two reasons, both verified Dec 10 2026:
//  1. Its baseUrl constructor form sends `Authorization: Bearer undefined`,
//     which Koios' public tier rejects ("Unauthorized Auth Token").
//  2. Its axios transport cannot reach Koios from this environment at all
//     (14/14 network failures), while native fetch — which honors the
//     NODE_USE_ENV_PROXY egress proxy — succeeds on the first attempt.
//     Mesh 2.0.1's error parser also crashes on network errors in Node
//     (`instanceof XMLHttpRequest`, circular JSON.stringify), hiding causes.
//
// This class mirrors KoiosProvider's endpoint choices and response mappings
// (MeshJS 2.0.1) so behavior matches, but transports over fetch with a
// timeout + retry wrapper suited to a flickering egress proxy. Keyless by
// default; pass a token to raise Koios' public rate limits. Script
// evaluation is local (TxBuilder's OfflineEvaluatorScalus), so this
// provider's evaluateTx (Koios' Ogmios passthrough) is only a fallback.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import {
  castProtocol,
  DEFAULT_FETCHER_OPTIONS,
  hexToBytes,
  parseAssetUnit,
  resolveRewardAddress,
  toBytes,
  toUTF8,
  type AccountInfo,
  type Action,
  type AssetMetadata,
  type BlockInfo,
  type ConstitutionState,
  type GovernanceProposalInfo,
  type IEvaluator,
  type IFetcher,
  type IFetcherOptions,
  type IListener,
  type ISubmitter,
  type Protocol,
  type TransactionInfo,
  type UTxO,
} from "@meshsdk/core";

export type KoiosNetwork = "preview" | "preprod" | "mainnet";

const KOIOS_HOSTS: Record<KoiosNetwork, string> = {
  preview: "preview.koios.rest",
  preprod: "preprod.koios.rest",
  mainnet: "api.koios.rest",
};

type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  value: string;
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
  datum_hash?: string | null;
  inline_datum?: { bytes: string } | null;
  reference_script?: { hash: string; type: string; bytes: string } | null;
};

export class KoiosFetchProvider
  implements IFetcher, ISubmitter, IEvaluator, IListener
{
  readonly network: string;
  private readonly baseUrl: string;
  private readonly token?: string;
  // Short-lived tip memo: protocol-parameter and cost-model fetches each
  // re-ask for the tip to learn the epoch; on a flickering egress every
  // spared request matters. 60 s staleness only shifts validity lower
  // bounds slightly into the past, which stays valid.
  private tipMemo?: { at: number; value: unknown };

  constructor(network: KoiosNetwork, token?: string) {
    this.network = network;
    this.baseUrl = `https://${KOIOS_HOSTS[network]}/api/v1`;
    this.token = token || undefined;
  }

  // -- transport -----------------------------------------------------------

  // Ferry cache: when KOIOS_CACHE_FILE is set, successful live responses are
  // written through to it; with KOIOS_CACHE_ONLY=1, reads are served from it
  // and misses throw FERRY_MISS:<key> so a browser/Actions ferry can fetch
  // exactly that call. Submit in cache-only mode throws FERRY_SUBMIT:<hex>.
  private cacheKey(path: string, init: { method?: string; body?: unknown }): string {
    return `${init.method ?? (init.body !== undefined ? "POST" : "GET")} ${path} ${JSON.stringify(init.body ?? "")}`;
  }

  private readCache(): Record<string, unknown> {
    const file = process.env.KOIOS_CACHE_FILE;
    if (!file || !existsSync(file)) return {};
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  private writeCache(key: string, value: unknown): void {
    const file = process.env.KOIOS_CACHE_FILE;
    if (!file) return;
    const cache = this.readCache();
    cache[key] = value;
    writeFileSync(file, JSON.stringify(cache));
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; rawBody?: Uint8Array; headers?: Record<string, string> } = {},
    okStatuses: number[] = [200],
  ): Promise<T> {
    const cacheOnly = process.env.KOIOS_CACHE_ONLY === "1";
    const key = this.cacheKey(path, init);
    if (cacheOnly) {
      const cache = this.readCache();
      if (key in cache) return cache[key] as T;
      throw new Error(`FERRY_MISS:${key}`);
    }
    // Read-through cache for epoch-scoped data: epoch_params (protocol
    // parameters + cost models) cannot change inside an epoch, so a cached
    // copy stays correct and spares the flickering egress on every build.
    if (
      process.env.KOIOS_CACHE_FILE &&
      (path.startsWith("epoch_params") || path.startsWith("genesis"))
    ) {
      const cache = this.readCache();
      if (key in cache) return cache[key] as T;
    }
    if (path === "tip" && this.tipMemo && Date.now() - this.tipMemo.at < 60_000) {
      return this.tipMemo.value as T;
    }
    const url = path.startsWith("http") ? path : `${this.baseUrl}/${path}`;
    const debug = process.env.KOIOS_DEBUG === "1";
    const ferry = process.env.KOIOS_FERRY === "1";
    let lastErr: unknown;
    // With the ferry armed, fail over to it quickly instead of burning
    // ten 90 s timeouts per call on a dead egress window.
    for (let attempt = 1; attempt <= (ferry ? 2 : 10); attempt++) {
      try {
        if (debug) console.error(`[koios] ${path} attempt ${attempt}`);
        const headers: Record<string, string> = { ...(init.headers ?? {}) };
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
        let body: string | Uint8Array | undefined;
        if (init.rawBody) {
          body = init.rawBody;
        } else if (init.body !== undefined) {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify(init.body);
        }
        const res = await fetch(url, {
          method: init.method ?? (body ? "POST" : "GET"),
          headers,
          body,
          // Generous: successful responses through this egress proxy
          // sometimes take 45-70 s; a shorter abort kills would-be successes.
          signal: AbortSignal.timeout(90_000),
        });
        const text = await res.text();
        if (!okStatuses.includes(res.status)) {
          throw new Error(`Koios ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        const parsed = (text ? JSON.parse(text) : undefined) as T;
        this.writeCache(key, parsed);
        if (path === "tip") this.tipMemo = { at: Date.now(), value: parsed };
        return parsed;
      } catch (err) {
        lastErr = err;
        if (debug)
          console.error(
            `[koios] ${path} attempt ${attempt} failed: ${err instanceof Error ? `${err.name}: ${err.message.slice(0, 140)}` : String(err)}`,
          );
        // A definitive HTTP answer (4xx other than 429) will not change on retry.
        if (err instanceof Error && /HTTP 4(?!29)/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, 10_000)));
      }
    }
    if (ferry) {
      const value = await this.ferryRequest<T>(path, init, okStatuses, key);
      this.writeCache(key, value);
      if (path === "tip") this.tipMemo = { at: Date.now(), value };
      return value;
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`Koios ${path} failed after retries: ${String(lastErr)}`);
  }

  // -- GitHub Actions ferry ---------------------------------------------------
  // The VM egress proxy stalls in long windows; GitHub's route flickers on
  // a different cadence. With KOIOS_FERRY=1, a request that cannot get
  // through directly is dispatched to the cardano-koios-ferry workflow,
  // which calls Koios from a runner and commits results.json; we pull
  // until our request id lands. Only pre-signed CBOR crosses for submits;
  // no keys ever leave this machine.
  private async ferryRequest<T>(
    path: string,
    init: { method?: string; body?: unknown; rawBody?: Uint8Array; headers?: Record<string, string> },
    okStatuses: number[],
    key: string,
  ): Promise<T> {
    const repo = process.env.KOIOS_FERRY_REPO ?? "georgeonweb3/cardano-koios-ferry";
    const dir =
      process.env.KOIOS_FERRY_DIR ??
      `${process.env.HOME}/workspace/scratch/cardano-devex/prep/ferry`;
    const id = randomUUID();
    const debug = process.env.KOIOS_DEBUG === "1";
    const args = ["workflow", "run", "ferry.yml", "--repo", repo, "-f", `fid=${id}`];
    if (init.rawBody) {
      const cbor = [...init.rawBody].map((b) => b.toString(16).padStart(2, "0")).join("");
      args.push("-f", "mode=submit", "-f", `cbor=${cbor}`);
    } else {
      const requests = [
        {
          key,
          method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
          path,
          body: init.body ?? "",
        },
      ];
      args.push("-f", "mode=fetch", "-f", `requests=${JSON.stringify(requests)}`);
    }
    // Dispatch (gh api rides the same flickering egress; retry until the
    // run is accepted).
    let dispatched = false;
    for (let i = 0; i < 40 && !dispatched; i++) {
      try {
        execFileSync("gh", args, { stdio: "pipe", timeout: 120_000 });
        dispatched = true;
      } catch {
        if (debug) console.error(`[ferry] dispatch retry ${i + 1} for ${path}`);
        await new Promise((r) => setTimeout(r, 20_000));
      }
    }
    if (!dispatched) throw new Error(`ferry dispatch failed for ${path}`);
    if (debug) console.error(`[ferry] dispatched ${path} as ${id}`);
    // Poll the ferry repo until our results land.
    const deadline = Date.now() + 900_000;
    while (Date.now() < deadline) {
      try {
        execFileSync("git", ["-C", dir, "pull", "-q"], { stdio: "pipe", timeout: 120_000 });
      } catch {
        // pull flicker; results file may still update next round
      }
      try {
        const doc = JSON.parse(readFileSync(`${dir}/results.json`, "utf-8")) as {
          id: string;
          results: { key: string; status: number; json?: unknown; text?: string }[];
        };
        if (doc.id === id) {
          const result = doc.results[0];
          if (!result || !okStatuses.includes(result.status)) {
            throw new Error(
              `Koios ${path} HTTP ${result?.status ?? 0}: ${(result?.text ?? "").slice(0, 200)}`,
            );
          }
          if (result.json !== undefined) return result.json as T;
          const text = result.text ?? "";
          return (text ? JSON.parse(text) : undefined) as T;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Koios ")) throw err;
      }
      await new Promise((r) => setTimeout(r, 20_000));
    }
    throw new Error(`ferry timed out for ${path}`);
  }

  private getJson<T>(path: string): Promise<T> {
    return this.request<T>(path);
  }

  private postJson<T>(path: string, body: unknown, okStatuses = [200]): Promise<T> {
    return this.request<T>(path, { method: "POST", body }, okStatuses);
  }

  // -- UTxO mapping (mirrors KoiosProvider.toUTxO) -------------------------

  private toUTxO(utxo: KoiosUtxo, address: string): UTxO {
    return {
      input: { outputIndex: utxo.tx_index, txHash: utxo.tx_hash },
      output: {
        address,
        amount: [
          { unit: "lovelace", quantity: utxo.value },
          ...utxo.asset_list.map((a) => ({
            unit: `${a.policy_id}${a.asset_name}`,
            quantity: `${a.quantity}`,
          })),
        ],
        dataHash: utxo.datum_hash ?? undefined,
        plutusData: utxo.inline_datum?.bytes ?? undefined,
        scriptRef: resolveScriptRef(utxo.reference_script),
        scriptHash: utxo.reference_script?.hash ?? undefined,
      },
    };
  }

  /** Map a tx_info inputs/outputs array to Mesh UTxOs (absent → empty). */
  private mapTxUtxos(list: any[] | undefined): UTxO[] {
    return (list ?? []).map((u) =>
      this.toUTxO(u as KoiosUtxo, u.payment_addr?.bech32 ?? ""),
    );
  }

  // -- IFetcher --------------------------------------------------------------

  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    const rewardAddress = address.startsWith("addr")
      ? resolveRewardAddress(address)
      : address;
    const data = await this.postJson<any[]>("account_info", {
      _stake_addresses: [rewardAddress],
    });
    return {
      poolId: data[0].delegated_pool,
      active: data[0].status === "registered",
      balance: data[0].total_balance.toString(),
      rewards: data[0].rewards_available,
      withdrawals: data[0].withdrawals,
    };
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const data = await this.postJson<any[]>("address_info", { _addresses: [address] });
    const utxos = data
      .flatMap((info) => (info.utxo_set ?? []) as KoiosUtxo[])
      .map((utxo) => this.toUTxO(utxo, address));
    return asset !== undefined
      ? utxos.filter((u) => u.output.amount.some((a) => a.unit === asset))
      : utxos;
  }

  async fetchAddressAssets(
    address: string,
  ): Promise<{ unit: string; quantity: string }[]> {
    const utxos = await this.fetchAddressUTxOs(address);
    const totals = new Map<string, bigint>();
    for (const u of utxos)
      for (const a of u.output.amount)
        totals.set(a.unit, (totals.get(a.unit) ?? 0n) + BigInt(a.quantity));
    return [...totals.entries()].map(([unit, quantity]) => ({
      unit,
      quantity: quantity.toString(),
    }));
  }

  async fetchAddressTxs(
    address: string,
    option: IFetcherOptions = DEFAULT_FETCHER_OPTIONS,
  ): Promise<TransactionInfo[]> {
    const pageSize = 1000;
    const allHashes: string[] = [];
    let page = 0;
    while (page < (option.maxPage ?? 100)) {
      const data = await this.postJson<any[]>(
        `address_txs?offset=${page * pageSize}&limit=${pageSize}${option.order ? `&order=${option.order}` : ""}`,
        { _addresses: [address] },
        [200, 202],
      );
      const hashes = (data ?? []).map((tx) => tx.tx_hash as string);
      allHashes.push(...hashes);
      if (hashes.length < pageSize) break;
      page++;
    }
    if (allHashes.length === 0) return [];
    const results: TransactionInfo[] = [];
    for (let i = 0; i < allHashes.length; i += 1000) {
      const data = await this.postJson<any[]>(
        "tx_info",
        { _tx_hashes: allHashes.slice(i, i + 1000) },
        [200, 202],
      );
      results.push(
        ...data.map((tx) => ({
          block: tx.block_hash ?? "",
          deposit: tx.deposit?.toString() ?? "0",
          fees: tx.fee?.toString() ?? "0",
          hash: tx.tx_hash,
          index: tx.tx_block_index ?? 0,
          inputs: this.mapTxUtxos(tx.inputs),
          outputs: this.mapTxUtxos(tx.outputs),
          invalidAfter: tx.invalid_hereafter?.toString() ?? "",
          invalidBefore: tx.invalid_before?.toString() ?? "",
          slot: tx.absolute_slot?.toString() ?? "",
          size: tx.tx_size ?? 0,
        })),
      );
    }
    return results;
  }

  async fetchAddressTransactions(address: string): Promise<TransactionInfo[]> {
    return this.fetchAddressTxs(address);
  }

  async fetchAssetAddresses(
    asset: string,
  ): Promise<{ address: string; quantity: string }[]> {
    const { policyId, assetName } = parseAssetUnit(asset);
    const data = await this.getJson<any[]>(
      `asset_addresses?_asset_policy=${policyId}&_asset_name=${assetName}`,
    );
    return data.map((item) => ({
      address: item.payment_address,
      quantity: item.quantity,
    }));
  }

  async fetchAssetMetadata(asset: string): Promise<AssetMetadata> {
    const { policyId, assetName } = parseAssetUnit(asset);
    const data = await this.getJson<any[]>(
      `asset_info?_asset_policy=${policyId}&_asset_name=${assetName}`,
    );
    return {
      ...data[0].minting_tx_metadata[721][policyId][toUTF8(assetName)],
      fingerprint: data[0].fingerprint,
      totalSupply: data[0].total_supply,
      mintingTxHash: data[0].minting_tx_hash,
      mintCount: data[0].mint_cnt,
    };
  }

  async fetchBlockInfo(hash: string): Promise<BlockInfo> {
    const data = await this.postJson<any[]>("block_info", { _block_hashes: [hash] });
    return {
      confirmations: data[0].num_confirmations,
      epoch: data[0].epoch_no,
      epochSlot: data[0].epoch_slot.toString(),
      fees: data[0].total_fees ?? "",
      hash: data[0].hash,
      height: data[0].block_height ?? undefined,
      nextBlock: data[0].child_hash ?? "",
      operationalCertificate: data[0].op_cert,
      output: data[0].total_output ?? "0",
      previousBlock: data[0].parent_hash,
      size: data[0].block_size,
      slot: data[0].abs_slot.toString(),
      slotLeader: data[0].pool ?? "",
      time: data[0].block_time,
      txCount: data[0].tx_count,
      VRFKey: data[0].vrf_key,
    };
  }

  async fetchLatestBlock(): Promise<BlockInfo> {
    const data = await this.getJson<any[]>("tip");
    if (!data[0]?.hash) throw new Error("Koios tip returned no block");
    return this.fetchBlockInfo(data[0].hash);
  }

  async fetchCollectionAssets(
    policyId: string,
  ): Promise<{ assets: { unit: string; quantity: string }[] }> {
    const data = await this.getJson<any[]>(`policy_asset_info?_asset_policy=${policyId}`);
    return {
      assets: data.map((asset) => ({
        unit: `${asset.policy_id}${asset.asset_name}`,
        quantity: asset.total_supply,
      })),
    };
  }

  async fetchConstitution(): Promise<ConstitutionState> {
    const data = await this.postJson<any>("ogmios", {
      jsonrpc: "2.0",
      method: "queryLedgerState/constitution",
      id: 1,
    });
    const state = data?.result;
    const scriptHash = state?.guardrails?.hash;
    if (
      typeof state?.metadata?.url !== "string" ||
      !/^[a-f\d]{64}$/i.test(state.metadata.hash) ||
      (state.guardrails !== null && !/^[a-f\d]{56}$/i.test(scriptHash))
    ) {
      throw new Error("Koios did not return the current constitution");
    }
    return {
      anchor: { anchorUrl: state.metadata.url, anchorDataHash: state.metadata.hash },
      ...(scriptHash && { guardrailScriptHash: scriptHash }),
    };
  }

  async fetchHandle(_handle: string): Promise<AssetMetadata> {
    throw new Error(
      "Does not support fetching addresses by handle on non-mainnet networks.",
    );
  }

  async fetchHandleAddress(_handle: string): Promise<string> {
    throw new Error(
      "Does not support fetching addresses by handle on non-mainnet networks.",
    );
  }

  async fetchProtocolParameters(epoch?: number): Promise<Protocol> {
    let target = epoch;
    if (target === undefined || Number.isNaN(target)) {
      const tip = await this.getJson<any[]>("tip");
      target = tip[0].epoch_no;
    }
    const data = await this.getJson<any[]>(`epoch_params?_epoch_no=${target}`);
    const p = data[0];
    return castProtocol({
      coinsPerUtxoSize: p.coins_per_utxo_size,
      collateralPercent: p.collateral_percent,
      decentralisation: p.decentralisation,
      epoch: p.epoch_no,
      keyDeposit: p.key_deposit,
      maxBlockExMem: p.max_block_ex_mem.toString(),
      maxBlockExSteps: p.max_block_ex_steps.toString(),
      maxBlockHeaderSize: p.max_bh_size,
      maxBlockSize: p.max_block_size,
      maxCollateralInputs: p.max_collateral_inputs,
      maxTxExMem: p.max_tx_ex_mem.toString(),
      maxTxExSteps: p.max_tx_ex_steps.toString(),
      maxTxSize: p.max_tx_size,
      maxValSize: p.max_val_size,
      minFeeA: p.min_fee_a,
      minFeeB: p.min_fee_b,
      minPoolCost: p.min_pool_cost,
      poolDeposit: p.pool_deposit,
      priceMem: p.price_mem,
      priceStep: p.price_step,
    });
  }

  async fetchCostModels(epoch?: number): Promise<number[][]> {
    let target = epoch;
    if (target === undefined) {
      const tip = await this.getJson<any[]>("tip");
      target = tip[0].epoch_no;
    }
    const data = await this.getJson<any[]>(`epoch_params?_epoch_no=${target}`);
    const cm = data[0]?.cost_models;
    if (!cm) throw new Error("Koios epoch_params returned no cost models");
    return ["PlutusV1", "PlutusV2", "PlutusV3"]
      .filter((v) => Array.isArray(cm[v]) && cm[v].length > 0)
      .map((v) => cm[v] as number[]);
  }

  async fetchTxInfo(hash: string): Promise<TransactionInfo> {
    const data = await this.postJson<any[]>("tx_info", { _tx_hashes: [hash] });
    if (Array.isArray(data) && data.length === 0) {
      throw new Error(`Transaction ${hash} not found`);
    }
    const tx = data[0];
    return {
      block: tx.block_hash,
      blockHeight: tx.block_height ?? undefined,
      deposit: tx.deposit,
      fees: tx.fee,
      hash: tx.tx_hash,
      index: tx.tx_block_index,
      inputs: this.mapTxUtxos(tx.inputs),
      outputs: this.mapTxUtxos(tx.outputs),
      invalidAfter: tx.invalid_after?.toString() ?? "",
      invalidBefore: tx.invalid_before?.toString() ?? "",
      slot: tx.absolute_slot.toString(),
      size: tx.tx_size,
      ...(typeof tx.valid_contract === "boolean" && {
        validContract: tx.valid_contract,
      }),
    };
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const data = await this.postJson<any[]>("tx_info", {
      _tx_hashes: [hash],
      _assets: true,
      _scripts: true,
      _bytecode: true,
    });
    if (!data[0]) throw new Error(`Transaction ${hash} not found`);
    const utxos = (data[0].outputs as any[]).map((utxo) =>
      this.toUTxO(utxo as KoiosUtxo, utxo.payment_addr.bech32),
    );
    return index !== undefined
      ? utxos.filter((u) => u.input.outputIndex === index)
      : utxos;
  }

  async fetchGovernanceProposal(
    txHash: string,
    certIndex: number,
  ): Promise<GovernanceProposalInfo> {
    const data = await this.getJson<any[]>(
      `proposal_list?_proposal_tx_hash=eq.${txHash}`,
    );
    const proposal = (data ?? []).find((p) => p.proposal_index === certIndex);
    if (!proposal) {
      throw new Error(`Governance proposal not found: ${txHash}#${certIndex}`);
    }
    return {
      txHash: proposal.proposal_tx_hash,
      certIndex: proposal.proposal_index,
      governanceType: proposal.proposal_type,
      deposit: proposal.deposit,
      returnAddress: proposal.return_address,
      governanceDescription: proposal.proposal_description ?? "",
      ratifiedEpoch: proposal.ratified_epoch ?? 0,
      enactedEpoch: proposal.enacted_epoch ?? 0,
      droppedEpoch: proposal.dropped_epoch ?? 0,
      expiredEpoch: proposal.expired_epoch ?? 0,
      expiration: proposal.expiration ?? 0,
      metadata: proposal.meta_json ?? {},
    };
  }

  async get(url: string): Promise<any> {
    const path = url.startsWith("http") ? url : url.replace(/^\//, "");
    // Scaffold code asks Blockfrost-shaped questions through get(); Koios
    // has no blocks/latest, so answer it from the tip in Blockfrost shape.
    if (path === "blocks/latest") {
      const tip = await this.getJson<any[]>("tip");
      const t = tip[0];
      return {
        slot: t.abs_slot,
        time: t.block_time,
        hash: t.hash,
        height: t.block_height,
        epoch: t.epoch_no,
        epoch_slot: t.epoch_slot,
      };
    }
    return this.request(path);
  }

  // -- IListener -------------------------------------------------------------

  onTxConfirmed(txHash: string, callback: () => void, limit = 100): void {
    let attempts = 0;
    const checkTx = setInterval(() => {
      if (attempts >= limit) clearInterval(checkTx);
      this.fetchTxInfo(txHash)
        .then((txInfo) =>
          this.fetchBlockInfo(txInfo.block).then((blockInfo) => {
            if (blockInfo?.confirmations > 0) {
              clearInterval(checkTx);
              callback();
            }
          }),
        )
        .catch(() => {
          attempts += 1;
        });
    }, 5000);
  }

  async awaitTransactionConfirmation(
    txHash: string,
    timeoutMs = 120_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.fetchTxInfo(txHash);
        return true;
      } catch {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    return false;
  }

  // -- ISubmitter --------------------------------------------------------------

  async submitTx(tx: string): Promise<string> {
    if (process.env.KOIOS_CACHE_ONLY === "1") {
      throw new Error(`FERRY_SUBMIT:${tx}`);
    }
    const data = await this.request<unknown>(
      "submittx",
      {
        method: "POST",
        rawBody: toBytes(tx),
        headers: { "Content-Type": "application/cbor" },
      },
      [202],
    );
    // Koios answers 202 with the tx hash as a JSON string.
    return typeof data === "string" ? data : String(data);
  }

  // -- IEvaluator (Koios' Ogmios passthrough, as KoiosProvider does) ---------

  async evaluateTx(
    cbor: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    if (additionalTxs && additionalTxs.length > 0) {
      throw new Error(
        "KoiosFetchProvider.evaluateTx does not support additionalTxs; pass additionalUtxos instead",
      );
    }
    const additionalUtxo = (additionalUtxos ?? []).map((utxo) => ({
      transaction: { id: utxo.input.txHash },
      index: utxo.input.outputIndex,
      address: utxo.output.address,
      value: parseValueForOgmios(utxo),
    }));
    const data = await this.postJson<any>(
      "ogmios",
      {
        jsonrpc: "2.0",
        method: "evaluateTransaction",
        params: { transaction: { cbor }, additionalUtxo },
      },
      [200, 202],
    );
    if (!data.result || !data.result.length) return [];
    return data.result.map((val: any) => {
      if (!val.validator || !val.budget) {
        throw new Error("Invalid response format");
      }
      return {
        index: val.validator.index,
        tag:
          val.validator.purpose.toUpperCase() === "PUBLISH"
            ? "CERT"
            : val.validator.purpose.toUpperCase(),
        budget: { mem: val.budget.memory, steps: val.budget.cpu },
      };
    });
  }
}

function parseValueForOgmios(utxo: UTxO): Record<string, unknown> {
  const value: Record<string, any> = {};
  for (const { unit, quantity } of utxo.output.amount) {
    if (unit === "lovelace") {
      value.ada = { lovelace: Number(quantity) };
    } else {
      const { policyId, assetName } = parseAssetUnit(unit);
      value[policyId] = value[policyId] ?? {};
      value[policyId][assetName] = Number(quantity);
    }
  }
  return value;
}

// -- reference scripts -------------------------------------------------------
// Mesh's UTxO.output.scriptRef is the CBOR of a Cardano ScriptRef:
// [tag, scriptBytes] with tag 1/2/3 for Plutus V1/V2/V3. Koios reports
// reference script bytes double-CBOR-encoded (a CBOR byte string wrapping
// the script's own CBOR byte string); unwrap to the raw script bytes.
// Native (timelock) reference scripts are not reconstructed — no flow in
// this project reads them; scriptHash is still reported.

function resolveScriptRef(
  ref: { hash: string; type: string; bytes: string } | null | undefined,
): string | undefined {
  if (!ref || !ref.type.startsWith("plutus")) return undefined;
  const tag = { plutusV1: 1, plutusV2: 2, plutusV3: 3 }[ref.type];
  if (tag === undefined) return undefined;
  const scriptBytes = unwrapScriptBytes(hexToBytes(ref.bytes));
  const out = new Uint8Array(2 + cborBytesLength(scriptBytes.length) + scriptBytes.length);
  out[0] = 0x82; // array(2)
  out[1] = tag;
  writeCborBytes(out, 2, scriptBytes);
  return [...out].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unwrapScriptBytes(bytes: Uint8Array): Uint8Array {
  const outer = readCborBytes(bytes, 0);
  if (!outer || outer.next !== bytes.length) return bytes;
  const inner = readCborBytes(outer.content, 0);
  if (inner && inner.next === outer.content.length) return inner.content;
  return outer.content;
}

function readCborBytes(
  bytes: Uint8Array,
  offset: number,
): { content: Uint8Array; next: number } | null {
  if (offset >= bytes.length) return null;
  const head = bytes[offset];
  if (head >> 5 !== 2) return null; // major type 2 = byte string
  const info = head & 0x1f;
  let len: number;
  let pos = offset + 1;
  if (info < 24) {
    len = info;
  } else if (info === 24) {
    len = bytes[pos];
    pos += 1;
  } else if (info === 25) {
    len = (bytes[pos] << 8) | bytes[pos + 1];
    pos += 2;
  } else if (info === 26) {
    len =
      bytes[pos] * 2 ** 24 + bytes[pos + 1] * 2 ** 16 + bytes[pos + 2] * 2 ** 8 + bytes[pos + 3];
    pos += 4;
  } else {
    return null;
  }
  if (pos + len > bytes.length) return null;
  return { content: bytes.slice(pos, pos + len), next: pos + len };
}

function cborBytesLength(len: number): number {
  if (len < 24) return 1;
  if (len < 256) return 2;
  if (len < 65536) return 3;
  return 5;
}

function writeCborBytes(out: Uint8Array, offset: number, bytes: Uint8Array): void {
  const len = bytes.length;
  let pos = offset;
  if (len < 24) {
    out[pos++] = 0x40 + len;
  } else if (len < 256) {
    out[pos++] = 0x58;
    out[pos++] = len;
  } else if (len < 65536) {
    out[pos++] = 0x59;
    out[pos++] = len >> 8;
    out[pos++] = len & 0xff;
  } else {
    out[pos++] = 0x5a;
    out[pos++] = (len >>> 24) & 0xff;
    out[pos++] = (len >>> 16) & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    out[pos++] = len & 0xff;
  }
  out.set(bytes, pos);
}
