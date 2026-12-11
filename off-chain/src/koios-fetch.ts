// Node twin of the browser-safe Koios core (koios-core.ts): same endpoint
// mappings, plus the VM-egress workarounds this build environment needs.
//
// The VM egress proxy stalls in long windows; GitHub's route flickers on a
// different cadence. With KOIOS_FERRY=1, a request that cannot get through
// directly is dispatched to the cardano-koios-ferry workflow, which calls
// Koios from a runner and commits results.json; we pull until our request
// id lands. Only pre-signed CBOR crosses for submits; no keys ever leave
// this machine. With KOIOS_CACHE_FILE set, successful live responses are
// written through to it; with KOIOS_CACHE_ONLY=1, reads are served from it
// and misses throw FERRY_MISS:<key> so a browser/Actions ferry can fetch
// exactly that call. Submit in cache-only mode throws FERRY_SUBMIT:<hex>.
//
// Everything Node-only lives here, behind the core's transport hooks, so
// the browser bundle (which imports koios-core.ts) never sees it.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import {
  KoiosCoreProvider,
  type KoiosNetwork,
  type KoiosRequestInit,
} from "./koios-core.js";

export type { KoiosNetwork } from "./koios-core.js";

export class KoiosFetchProvider extends KoiosCoreProvider {
  constructor(network: KoiosNetwork, token?: string) {
    super(network, token);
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

  protected override cacheLookup(
    path: string,
    _init: KoiosRequestInit,
    key: string,
  ): { hit: true; value: unknown } | { hit: false } {
    if (process.env.KOIOS_CACHE_ONLY === "1") {
      const cache = this.readCache();
      if (key in cache) return { hit: true, value: cache[key] };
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
      if (key in cache) return { hit: true, value: cache[key] };
    }
    return { hit: false };
  }

  protected override cacheStore(key: string, value: unknown): void {
    const file = process.env.KOIOS_CACHE_FILE;
    if (!file) return;
    const cache = this.readCache();
    cache[key] = value;
    writeFileSync(file, JSON.stringify(cache));
  }

  protected override attemptBudget(): number {
    // With the ferry armed, fail over to it quickly instead of burning
    // ten 90 s timeouts per call on a dead egress window.
    return process.env.KOIOS_FERRY === "1" ? 2 : 10;
  }

  protected override debugLog(message: string): void {
    if (process.env.KOIOS_DEBUG === "1") console.error(message);
  }

  protected override beforeSubmit(tx: string): void {
    if (process.env.KOIOS_CACHE_ONLY === "1") {
      throw new Error(`FERRY_SUBMIT:${tx}`);
    }
  }

  protected override async fallbackRequest<T>(
    path: string,
    init: KoiosRequestInit,
    okStatuses: number[],
    key: string,
    lastErr: unknown,
  ): Promise<T> {
    if (process.env.KOIOS_FERRY !== "1") {
      throw lastErr instanceof Error
        ? lastErr
        : new Error(`Koios ${path} failed after retries: ${String(lastErr)}`);
    }
    return this.ferryRequest<T>(path, init, okStatuses, key);
  }

  // -- GitHub Actions ferry ---------------------------------------------------

  private async ferryRequest<T>(
    path: string,
    init: KoiosRequestInit,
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
}
