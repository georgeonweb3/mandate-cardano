// Find the tx that spent the gift-card output of a create tx (the redeem).
// Read-only Koios: tx_info(create) -> gift output (inline datum) -> utxo_info
// spent_by, with address_txs fallback scan. Prints REDEEM_TX=<hash>.
// Usage: npx tsx scripts/find-redeem.ts <createTxHash>
const createTx = process.argv[2];
if (!createTx) { console.error("usage: find-redeem.ts <createTxHash>"); process.exit(1); }

async function post(path: string, body: unknown): Promise<any> {
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const res = await fetch(`https://preprod.koios.rest/api/v1/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      if (res.ok && text.length > 2) return JSON.parse(text);
      console.log(`  ${path} attempt ${attempt}: HTTP ${res.status} ${text.slice(0, 120)}`);
    } catch (e) {
      console.log(`  ${path} attempt ${attempt}: ${(e as Error).message.slice(0, 100)}`);
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return null;
}

const info = await post("tx_info", { _tx_hashes: [createTx] });
const t = info?.[0];
if (!t) { console.log("create tx not reachable"); process.exit(2); }
console.log(`create CONFIRMED block=${t.block_height}`);
const outs: any[] = t.outputs ?? [];
const gift = outs.find((o) => o.inline_datum != null) ?? outs.find((o) => o.asset_list?.length);
if (!gift) { console.log("no gift output identified"); process.exit(2); }
console.log(`gift output index=${gift.tx_index} addr=${gift.payment_addr?.bech32} value=${gift.value}`);

const utxo = await post("utxo_info", { _utxo_refs: [`${createTx}#${gift.tx_index}`], _extended: true });
const u = utxo?.[0];
if (u?.is_spent && u?.spent_by_tx_hash) {
  console.log(`REDEEM_TX=${u.spent_by_tx_hash}`);
} else {
  console.log(`utxo state: is_spent=${u?.is_spent} (not redeemed yet)`);
}

export {};
