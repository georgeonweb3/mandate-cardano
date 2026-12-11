// Mandate wallet UI: CIP-30 connect + browser-signed deposit/spend.
//
// Bundled by frontend/build.mjs into wallet.bundle.js (the dashboard in
// app.js stays dependency-free). Everything here runs against the deployed
// preprod Mandate: transactions are built by the same MandateWallet code
// the CLI uses (off-chain/src/browser.ts), signed inside the wallet
// extension, and submitted through Koios. The mandate's refusals surface
// verbatim — a refused spend moves no value, by design.

import "./shims/globals.ts";

import {
  browserDeposit,
  browserSpend,
  connectBrowserWallet,
  createBrowserMandate,
  listCip30Wallets,
  type BrowserMandate,
  type ConnectedWallet,
  type FrontendDeployment,
} from "../off-chain/src/browser.ts";

const ADA = 1_000_000;
const $ = (id: string) => document.getElementById(id)!;

function fmtAda(lovelace: bigint | number): string {
  return `${(Number(lovelace) / ADA).toLocaleString(undefined, {
    maximumFractionDigits: 6,
  })} ADA`;
}

function setStatus(html: string): void {
  $("walletStatus").innerHTML = html;
}

function setTxStatus(html: string): void {
  $("txStatus").innerHTML = html;
}

let mandate: BrowserMandate | null = null;
let connected: ConnectedWallet | null = null;

async function loadMandate(): Promise<BrowserMandate> {
  if (mandate) return mandate;
  const res = await fetch("./deployment.json");
  if (!res.ok) throw new Error(`deployment.json: HTTP ${res.status}`);
  const frontend = (await res.json()) as FrontendDeployment;
  mandate = createBrowserMandate(frontend);
  return mandate;
}

function refreshWalletList(): void {
  const select = $("walletSelect") as HTMLSelectElement;
  const wallets = listCip30Wallets();
  select.innerHTML = "";
  if (wallets.length === 0) {
    select.innerHTML = `<option value="">No CIP-30 wallet found</option>`;
    setStatus(
      `No Cardano wallet extension detected in this browser. Install a CIP-30 wallet ` +
        `(Eternl, Lace, Yoroi, Typhon…), set its network to <strong>Preprod</strong>, ` +
        `fund it from the preprod faucet, then reload this page. The dashboard and ` +
        `simulator above work without a wallet.`,
    );
    ($("connectWallet") as HTMLButtonElement).disabled = true;
    return;
  }
  for (const wallet of wallets) {
    const option = document.createElement("option");
    option.value = wallet.id;
    option.textContent = wallet.name;
    select.appendChild(option);
  }
  ($("connectWallet") as HTMLButtonElement).disabled = false;
  setStatus(
    `${wallets.length} wallet(s) found. Connect one on <strong>Preprod</strong> to deposit or spend.`,
  );
}

async function renderConnected(): Promise<void> {
  if (!connected || !mandate) return;
  let balance = "—";
  try {
    if (connected.wallet.getLovelace) {
      balance = fmtAda(BigInt(await connected.wallet.getLovelace()));
    }
  } catch {
    balance = "unavailable";
  }
  const roleNote =
    connected.role === "agent"
      ? "agent member key — may spend within the mandate"
      : connected.role === "admin"
        ? "admin member key — may spend and reconfigure"
        : connected.role === "payee"
          ? "approved payee — receives spends; deposits open"
          : "visitor — deposits open; spends need a member key";
  setStatus(
    `<span class="ok">Connected</span> via ${connected.walletId} · network: Preprod (testnet id ${connected.networkId})<br>` +
      `<span class="mono">${connected.address}</span><br>` +
      `Role: <strong>${connected.role}</strong> (${roleNote}) · balance ${balance}`,
  );
  ($("depositBtn") as HTMLButtonElement).disabled = false;
  ($("spendBtn") as HTMLButtonElement).disabled = !connected.canSpend;
  $("spendNote").textContent = connected.canSpend
    ? `Spends pay the approved payee ${mandate.frontend.payeeAddress} and must fit the caps above (fee charged as spend).`
    : "Spend is disabled: the connected key is not a mandate member. The validator would refuse it on-chain regardless.";
}

async function pollConfirmation(txHash: string): Promise<void> {
  if (!mandate) return;
  const explorer = `https://preprod.cardanoscan.io/transaction/${txHash}`;
  setTxStatus(
    `Submitted: <a href="${explorer}">${txHash.slice(0, 16)}…</a> — waiting for a block…`,
  );
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    try {
      const info = await mandate.provider.fetchTxInfo(txHash);
      if (info?.hash) {
        setTxStatus(
          `<span class="ok">Confirmed</span> in block ${info.block?.slice(0, 12) ?? ""}… · ` +
            `<a href="${explorer}">view transaction</a>. Dashboard refreshed.`,
        );
        window.dispatchEvent(new CustomEvent("mandate:tx-confirmed"));
        return;
      }
    } catch {
      // Not indexed yet; keep polling.
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  setTxStatus(
    `Submitted: <a href="${explorer}">${txHash.slice(0, 16)}…</a> — not indexed after 4 minutes; check the explorer.`,
  );
}

function setBusy(busy: boolean): void {
  ($("depositBtn") as HTMLButtonElement).disabled = busy || !connected;
  ($("spendBtn") as HTMLButtonElement).disabled =
    busy || !connected?.canSpend;
  ($("connectWallet") as HTMLButtonElement).disabled = busy;
}

async function onConnect(): Promise<void> {
  const select = $("walletSelect") as HTMLSelectElement;
  if (!select.value) return;
  setBusy(true);
  setStatus("Connecting — approve the connection in your wallet…");
  try {
    const m = await loadMandate();
    connected = await connectBrowserWallet(select.value, m.deployment, {
      payeeKeyHash: m.payeeKeyHash,
    });
    await renderConnected();
  } catch (error) {
    connected = null;
    setStatus(
      `<span class="err">Connection failed: ${error instanceof Error ? error.message : String(error)}</span>`,
    );
  } finally {
    setBusy(false);
    if (connected) await renderConnected();
  }
}

function amountLovelace(inputId: string): bigint {
  const value = Number(($(inputId) as HTMLInputElement).value);
  return BigInt(Math.round(value * ADA));
}

async function onDeposit(): Promise<void> {
  if (!connected) return;
  setBusy(true);
  setTxStatus("Building deposit — your wallet will ask you to sign…");
  try {
    const m = await loadMandate();
    const result = await browserDeposit(m, connected, amountLovelace("depositAmount"));
    if (!result.ok) {
      setTxStatus(`<span class="bad">Deposit failed: ${result.reason}</span>`);
      return;
    }
    await pollConfirmation(result.txHash);
    await renderConnected();
  } finally {
    setBusy(false);
  }
}

async function onSpend(): Promise<void> {
  if (!connected) return;
  setBusy(true);
  setTxStatus("Checking the mandate and building the spend…");
  try {
    const m = await loadMandate();
    const result = await browserSpend(m, connected, amountLovelace("spendAmount"));
    if (!result.ok) {
      setTxStatus(
        `<span class="bad">Refused: ${result.reason}.</span> No value moved — this refusal is the mandate working. ` +
          `Try an amount that fits the caps and the remaining window headroom above.`,
      );
      return;
    }
    await pollConfirmation(result.txHash);
    await renderConnected();
  } finally {
    setBusy(false);
  }
}

function main(): void {
  refreshWalletList();
  // Wallets inject asynchronously; re-scan shortly after load.
  setTimeout(refreshWalletList, 800);
  $("connectWallet").addEventListener("click", () => void onConnect());
  $("depositBtn").addEventListener("click", () => void onDeposit());
  $("spendBtn").addEventListener("click", () => void onSpend());
  void loadMandate()
    .then((m) => {
      $("spendPayee").textContent = m.frontend.payeeAddress;
    })
    .catch((error: unknown) => {
      setStatus(
        `<span class="err">Could not load the deployment: ${error instanceof Error ? error.message : String(error)}</span>`,
      );
    });
}

main();
