// Mandate frontend: live preprod state + spend simulation.
// Reads chain data from Koios (keyless public tier; set KOIOS_TOKEN in
// localStorage "mandate.koiosToken" to use a key) or Blockfrost when a
// project id is provided the same way. No build step, no dependencies.

import { computeNextState, mandateStateFromDatumHex, windowSpendAt } from "./mandate-state.mjs";

const $ = (id) => document.getElementById(id);
const ADA = 1_000_000;

function fmtAda(lovelace) {
  return `${(Number(lovelace) / ADA).toLocaleString(undefined, { maximumFractionDigits: 6 })} ADA`;
}

async function loadJson(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

async function koios(path, body) {
  const token = localStorage.getItem("mandate.koiosToken");
  const r = await fetch(`https://preprod.koios.rest/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`Koios ${path}: HTTP ${r.status}`);
  return r.json();
}

/** The wallet UTxO: the one at the wallet address holding the wallet NFT. */
async function fetchWalletUtxo(deployment) {
  const utxos = await koios("/address_utxos", {
    _addresses: [deployment.walletAddress],
    _extended: true,
  });
  const unit = deployment.walletPolicyId + deployment.walletTokenName;
  const utxo = utxos.find((u) =>
    (u.asset_list ?? []).some((a) => a.policy_id + a.asset_name === unit),
  );
  if (!utxo) throw new Error("wallet UTxO not found (not minted yet?)");
  return utxo;
}

function renderDeployment(d) {
  const rows = [
    ["Wallet address", d.walletAddress],
    ["Wallet policy ID", d.walletPolicyId],
    ["Wallet token name (hex)", d.walletTokenName],
    ["mandate_cap script hash", d.mandateScriptHash],
    ["Allowlist script hash", d.allowListScriptHash],
    ["Settings address", d.settingsAddress],
    ["Admin key hash", d.adminKeyHash],
    ["Agent key hash", d.agentKeyHash],
    ["Approved payee", d.payeeAddress],
    ["Caps", `per-tx ${fmtAda(d.caps.perTxCap)} · window ${fmtAda(d.caps.windowCap)} / ${(d.caps.windowMs / 3600000).toFixed(0)}h · sub-cap ${fmtAda(d.caps.recipientCaps[0]?.cap ?? 0)}`],
  ];
  $("deployment").innerHTML = rows
    .map(([k, v]) => `<tr><th>${k}</th><td class="mono">${v ?? "—"}</td></tr>`)
    .join("");
  $("walletAddr").textContent = d.walletAddress;
  $("caps").textContent = `${fmtAda(d.caps.perTxCap)} / ${fmtAda(d.caps.windowCap)}`;
  $("capsNote").textContent = `rolling ${(d.caps.windowMs / 3600000).toFixed(0)}h window, per-recipient sub-cap ${fmtAda(d.caps.recipientCaps[0]?.cap ?? 0)}`;
}

function renderHistory(state) {
  if (state.history.length === 0) {
    $("history").innerHTML = `<tr><td colspan="3">No spends recorded yet.</td></tr>`;
    return;
  }
  $("history").innerHTML = state.history
    .map(
      (r) =>
        `<tr><td>${new Date(r.atUpper).toISOString()}</td><td>${fmtAda(r.amount)}</td><td class="mono">${r.recipient.kind}:${r.recipient.hash}</td></tr>`,
    )
    .join("");
}

function renderProof(proof) {
  if (!proof?.rows?.length) {
    $("proof").textContent = "Adversary run pending — see PROOF.md in the repository.";
    return;
  }
  const rows = proof.rows
    .map(
      (r) =>
        `<tr><td>${r.id}</td><td>${r.attack}</td><td>${r.expected}</td><td class="${r.result === r.expected || (r.expected === "lands" && r.result === "landed") ? "ok" : "bad"}">${r.result}</td><td class="mono">${r.evidence}</td></tr>`,
    )
    .join("");
  $("proof").innerHTML = `<table><thead><tr><th>ID</th><th>Attack (attacker holds the agent key)</th><th>Expected</th><th>Result</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table><p>Run ${proof.ranAt ?? ""} on Cardano preprod. Full log: PROOF.md.</p>`;
}

let live = null;

async function main() {
  const deployment = await loadJson("./deployment.json");
  renderDeployment(deployment);
  try {
    renderProof(await loadJson("./proof.json"));
  } catch {
    renderProof(null);
  }

  const utxo = await fetchWalletUtxo(deployment);
  const datumHex = utxo.inline_datum?.bytes;
  if (!datumHex) throw new Error("wallet UTxO has no inline datum");
  const { state } = mandateStateFromDatumHex(datumHex);
  const params = {
    wallet: { kind: "script", hash: deployment.walletPolicyId },
    perTxCap: deployment.caps.perTxCap,
    windowMs: deployment.caps.windowMs,
    windowCap: deployment.caps.windowCap,
    recipientCaps: deployment.caps.recipientCaps.map((c) => ({
      recipient: { kind: "key", hash: c.recipientKeyHash },
      cap: c.cap,
    })),
  };
  live = { deployment, state, params };

  $("balance").textContent = fmtAda(utxo.value);
  const now = Date.now();
  const used = windowSpendAt(params, state, now);
  $("windowUsed").textContent = `${fmtAda(used)} of ${fmtAda(params.windowCap)}`;
  $("windowBar").style.width = `${Math.min(100, (used / params.windowCap) * 100)}%`;
  $("windowNote").textContent = `${fmtAda(Math.max(0, params.windowCap - used))} of window headroom right now`;
  renderHistory(state);
  $("status").innerHTML = `Live: wallet UTxO <span class="mono">${utxo.tx_hash}#${utxo.tx_index}</span> · <a href="https://preprod.cardanoscan.io/transaction/${utxo.tx_hash}">explorer</a>`;
}

$("simulate").addEventListener("click", () => {
  const out = $("simResult");
  if (!live) {
    out.innerHTML = `<span class="err">Live state not loaded yet.</span>`;
    return;
  }
  const amount = Math.round(Number($("amount").value) * ADA);
  const who = $("recipient").value;
  const recipient =
    who === "payee"
      ? { kind: "key", hash: live.deployment.caps.recipientCaps[0].recipientKeyHash }
      : { kind: "key", hash: "00".repeat(28) };
  const now = Math.floor(Date.now() / 1000) * 1000;
  const fee = 650_000; // pinned fee the CLI builds with; charged as spend
  const result = computeNextState(live.params, live.state, {
    lower: now,
    upper: now + Math.min(300_000, live.params.windowMs),
    txSpend: amount + fee,
    payouts: [{ recipient, amount }],
  });
  out.innerHTML = result.ok
    ? `<span class="ok">Allowed.</span> Charged ${fmtAda(result.effectiveSpend)} (payout + fee). New history would hold ${result.next.history.length} record(s).`
    : `<span class="bad">Refused: ${result.reason}.</span> On-chain this fails in script evaluation — no value moves.`;
});

main().catch((error) => {
  $("status").innerHTML = `<span class="err">Could not load live state: ${error.message}</span>`;
});

// The wallet bundle (wallet.bundle.js) fires this after a browser-signed
// deposit/spend confirms, so the dashboard re-reads the wallet UTxO.
window.addEventListener("mandate:tx-confirmed", () => {
  main().catch((error) => {
    $("status").innerHTML = `<span class="err">Could not refresh live state: ${error.message}</span>`;
  });
});
