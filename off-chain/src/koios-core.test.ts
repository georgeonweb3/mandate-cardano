import { afterEach, describe, expect, it, vi } from "vitest";

import { KoiosCoreProvider } from "./koios-core.js";

const WALLET_ADDRESS =
  "addr_test1wqhdcggjm7rr8k84xpmq58yns9ruex6lp485rukmelsrkugamwngc";

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    handler(url, init),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("KoiosCoreProvider (browser-safe core)", () => {
  it("maps address_info UTxOs to Mesh UTxOs with inline datums", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify([
            {
              utxo_set: [
                {
                  tx_hash: "ab".repeat(32),
                  tx_index: 0,
                  value: "999000000",
                  asset_list: [
                    {
                      policy_id: "2edc2112df8633d8f530760a1c938147cc9b5f0d4f41f2dbcfe03b71",
                      asset_name: "6d616e646174652d77616c6c6574",
                      quantity: "1",
                    },
                  ],
                  datum_hash: "cd".repeat(32),
                  inline_datum: { bytes: "d8799f" },
                  reference_script: null,
                },
              ],
            },
          ]),
          { status: 200 },
        ),
    );
    const provider = new KoiosCoreProvider("preprod");
    const utxos = await provider.fetchAddressUTxOs(WALLET_ADDRESS);
    expect(utxos).toHaveLength(1);
    expect(utxos[0].output.amount[0]).toEqual({
      unit: "lovelace",
      quantity: "999000000",
    });
    expect(utxos[0].output.plutusData).toBe("d8799f");
    // Asset filter keeps only UTxOs holding the wallet NFT.
    const filtered = await provider.fetchAddressUTxOs(
      WALLET_ADDRESS,
      "2edc2112df8633d8f530760a1c938147cc9b5f0d4f41f2dbcfe03b71" +
        "6d616e646174652d77616c6c6574",
    );
    expect(filtered).toHaveLength(1);
    const none = await provider.fetchAddressUTxOs(WALLET_ADDRESS, "ff".repeat(28));
    expect(none).toHaveLength(0);
  });

  it("does not retry a definitive 4xx answer", async () => {
    const fetchMock = stubFetch(
      () => new Response("bad request", { status: 400 }),
    );
    const provider = new KoiosCoreProvider("preprod");
    await expect(provider.get("tip")).rejects.toThrow(/HTTP 400/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("sends no Authorization header keyless, and Bearer with a token", async () => {
    const seen: Array<Record<string, string>> = [];
    stubFetch((_url, init) => {
      seen.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify([{ block_no: 1 }]), { status: 200 });
    });
    await new KoiosCoreProvider("preprod").get("tip");
    expect(seen[0].Authorization).toBeUndefined();
    await new KoiosCoreProvider("preprod", "secret-token").get("tip");
    expect(seen[1].Authorization).toBe("Bearer secret-token");
  });
});
