import { describe, expect, it, vi } from "vitest";

import {
  browserDeposit,
  browserSpend,
  connectBrowserWallet,
  listCip30Wallets,
  mandateDeploymentFromFrontend,
  paymentKeyHashOf,
  roleForKeyHash,
  signAndSubmit,
  type BrowserMandate,
  type BrowserWalletLike,
  type ConnectedWallet,
  type FrontendDeployment,
} from "./browser.js";
import { bundledBlueprint } from "./contract.js";
import type { MandateDeployment } from "./mandate.js";

// The deployed preprod Mandate (frontend/deployment.json, Dec 10 2026).
const ADMIN_HASH = "5cbf720ad61b500aa6d36b8c68064a1c1d9bc7d74984527ba1dd9b9d";
const AGENT_HASH = "c7c82d50eb624a959253f26a94f5bbddac168bdc7c6d75e540ad05df";
const PAYEE_HASH = "4c4c2078f7b7f3276db8102858507e164be9b55697643cda8783f521";
const PAYEE_ADDRESS =
  "addr_test1qpxycgrc77mlxfmdhqgzskzs0ctyh6d426tkg0x6s7pl2gwyveutyed4pvlrv399nnkgwtu4scv4q73t5pjyttg0gvkq5l8kj9";

const deployment: MandateDeployment = {
  settingsSeedUtxo: {
    txHash: "a712979632af576185f9170c1e816e141a1230c3f63a89eb3b32da442fac0559",
    outputIndex: 1,
  },
  walletSeedUtxo: {
    txHash: "5a0869467d3e0b7dccd99d4c574fa9a941d96a03ce6845cfa3bde806dd009ec7",
    outputIndex: 1,
  },
  settingsAuthKeyHash: ADMIN_HASH,
  admin: { kind: "key", hash: ADMIN_HASH },
  members: [AGENT_HASH, ADMIN_HASH],
  threshold: 1,
  caps: {
    perTxCap: 5_000_000,
    windowMs: 3_600_000,
    windowCap: 5_000_000,
    recipientCaps: [{ recipient: { kind: "key", hash: PAYEE_HASH }, cap: 5_000_000 }],
    allowedAddresses: [PAYEE_ADDRESS],
  },
};

const frontend: FrontendDeployment = {
  network: "preprod",
  walletAddress:
    "addr_test1wqhdcggjm7rr8k84xpmq58yns9ruex6lp485rukmelsrkugamwngc",
  walletPolicyId: "2edc2112df8633d8f530760a1c938147cc9b5f0d4f41f2dbcfe03b71",
  walletTokenName: "6d616e646174652d77616c6c6574",
  mandateScriptHash:
    "d76f76e3673c55e4c317bb77df5bf6584ad981284c12084ef8c584aa",
  allowListScriptHash:
    "c752aa60e373dbb0c84a50be985396e7a0ae6392b1dbcac6ce7de9e6",
  settingsAddress:
    "addr_test1wz4cryyav6jz4gfj49ethf8t4gmnutkq2fm4fnvyyaze8dqd72664",
  adminKeyHash: ADMIN_HASH,
  agentKeyHash: AGENT_HASH,
  payeeAddress: PAYEE_ADDRESS,
  caps: {
    perTxCap: 5_000_000,
    windowMs: 3_600_000,
    windowCap: 5_000_000,
    recipientCaps: [{ recipientKeyHash: PAYEE_HASH, cap: 5_000_000 }],
  },
  mandateDeployment: deployment,
};

function fakeWallet(overrides: Partial<BrowserWalletLike> = {}): BrowserWalletLike {
  return {
    getChangeAddress: async () => PAYEE_ADDRESS,
    getNetworkId: async () => 0,
    getUtxos: async () => [],
    signTx: async () => "signed",
    submitTx: async () => "hash",
    getLovelace: async () => "10000000",
    ...overrides,
  };
}

describe("listCip30Wallets", () => {
  it("lists only entries with an enable function, sorted by name", () => {
    const wallets = listCip30Wallets({
      cardano: {
        nami: { enable: async () => ({}), name: "Nami", apiVersion: "0.1.0" },
        eternl: { enable: async () => ({}), name: "Eternl", icon: "data:," },
        notawallet: { name: "Nope" },
        alsoNot: 42,
      },
    });
    expect(wallets.map((w) => w.id)).toEqual(["eternl", "nami"]);
    expect(wallets[0].name).toBe("Eternl");
    expect(wallets[1].apiVersion).toBe("0.1.0");
  });

  it("returns an empty list when window.cardano is absent", () => {
    expect(listCip30Wallets({})).toEqual([]);
    expect(listCip30Wallets({ cardano: undefined })).toEqual([]);
  });
});

describe("roleForKeyHash", () => {
  it("classifies admin, agent, payee and visitor keys", () => {
    expect(roleForKeyHash(deployment, ADMIN_HASH, PAYEE_HASH)).toBe("admin");
    expect(roleForKeyHash(deployment, AGENT_HASH, PAYEE_HASH)).toBe("agent");
    expect(roleForKeyHash(deployment, PAYEE_HASH, PAYEE_HASH)).toBe("payee");
    expect(roleForKeyHash(deployment, "00".repeat(28), PAYEE_HASH)).toBe("visitor");
    expect(roleForKeyHash(deployment, null, PAYEE_HASH)).toBe("visitor");
  });
});

describe("paymentKeyHashOf", () => {
  it("reads the payee payment key hash and tolerates junk", () => {
    expect(paymentKeyHashOf(PAYEE_ADDRESS)).toBe(PAYEE_HASH);
    expect(paymentKeyHashOf("not-an-address")).toBeNull();
  });
});

describe("connectBrowserWallet", () => {
  it("connects a testnet wallet and derives its role", async () => {
    const connected = await connectBrowserWallet("eternl", deployment, {
      payeeKeyHash: PAYEE_HASH,
      enable: async () => fakeWallet(),
    });
    expect(connected.address).toBe(PAYEE_ADDRESS);
    expect(connected.networkId).toBe(0);
    expect(connected.keyHash).toBe(PAYEE_HASH);
    expect(connected.role).toBe("payee");
    expect(connected.canSpend).toBe(false);
  });

  it("refuses a mainnet wallet before anything is built", async () => {
    await expect(
      connectBrowserWallet("eternl", deployment, {
        enable: async () => fakeWallet({ getNetworkId: async () => 1 }),
      }),
    ).rejects.toThrow(/Preprod/);
  });
});

describe("mandateDeploymentFromFrontend", () => {
  it("re-derives the deployed scripts and accepts the real deployment.json", () => {
    expect(bundledBlueprint).not.toBeNull();
    const derived = mandateDeploymentFromFrontend(frontend, bundledBlueprint!);
    expect(derived).toBe(deployment);
  });

  it("rejects a deployment.json whose hashes disagree with the derivation", () => {
    const stale = { ...frontend, mandateScriptHash: "00".repeat(28) };
    expect(() => mandateDeploymentFromFrontend(stale, bundledBlueprint!)).toThrow(
      /does not match/,
    );
  });
});

function fakeBuiltTx(signed: boolean) {
  return {
    txHash: "ab".repeat(32),
    signedTx: signed ? "deadbeef" : undefined,
    missing: signed ? [] : [{ keyHash: AGENT_HASH, roles: ["guard"] }],
    sign: vi.fn(async () => undefined),
    submit: vi.fn(async () => undefined),
  };
}

function connectedAs(role: ConnectedWallet["role"]): ConnectedWallet {
  return {
    walletId: "eternl",
    wallet: fakeWallet() as ConnectedWallet["wallet"],
    address: PAYEE_ADDRESS,
    networkId: 0,
    keyHash: AGENT_HASH,
    role,
    canSpend: role === "agent" || role === "admin",
  };
}

describe("signAndSubmit", () => {
  it("signs with the connected wallet, submits, and returns the hash", async () => {
    const built = fakeBuiltTx(true);
    const hash = await signAndSubmit(built as never, connectedAs("agent"));
    expect(hash).toBe("ab".repeat(32));
    expect(built.sign).toHaveBeenCalledWith({
      signers: [expect.anything()],
    });
    expect(built.submit).toHaveBeenCalledOnce();
  });

  it("refuses to submit when a required signature is missing", async () => {
    const built = fakeBuiltTx(false);
    await expect(
      signAndSubmit(built as never, connectedAs("visitor")),
    ).rejects.toThrow(/required signature/);
    expect(built.submit).not.toHaveBeenCalled();
  });
});

describe("browserDeposit / browserSpend", () => {
  function fakeMandate(overrides: Record<string, unknown> = {}): BrowserMandate {
    return {
      wallet: {
        deposit: vi.fn(async () => fakeBuiltTx(true)),
        spend: vi.fn(async () => ({
          ok: true as const,
          built: fakeBuiltTx(true),
          next: { history: [] },
        })),
        ...overrides,
      },
      provider: {} as never,
      deployment,
      frontend,
      payeeKeyHash: PAYEE_HASH,
    } as BrowserMandate;
  }

  it("deposit signs and submits through the connected wallet", async () => {
    const result = await browserDeposit(fakeMandate(), connectedAs("visitor"), 2_000_000n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.explorerUrl).toContain("preprod.cardanoscan.io/transaction/");
    }
  });

  it("deposit refuses a zero amount without building", async () => {
    const mandate = fakeMandate();
    const result = await browserDeposit(mandate, connectedAs("visitor"), 0n);
    expect(result.ok).toBe(false);
    expect(mandate.wallet.deposit).not.toHaveBeenCalled();
  });

  it("spend is refused for non-members before building", async () => {
    const mandate = fakeMandate();
    const result = await browserSpend(mandate, connectedAs("payee"), 2_000_000n);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not a mandate member/);
    expect(mandate.wallet.spend).not.toHaveBeenCalled();
  });

  it("spend surfaces the mandate refusal reason unchanged", async () => {
    const mandate = fakeMandate({
      spend: vi.fn(async () => ({
        ok: false as const,
        reason: "over the rolling window cap",
      })),
    });
    const result = await browserSpend(mandate, connectedAs("agent"), 50_000_000n);
    expect(result).toEqual({ ok: false, reason: "over the rolling window cap" });
  });

  it("spend lands for a member and returns the next state", async () => {
    const result = await browserSpend(fakeMandate(), connectedAs("agent"), 2_000_000n);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.next).toEqual({ history: [] });
  });
});
