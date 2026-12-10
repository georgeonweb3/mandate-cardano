// Verify tx hashes on preprod Koios tx_info with retries. Read-only.
// Usage: npx tsx scripts/verify-txs.ts <txHash> [txHash...]
const hashes = process.argv.slice(2);
if (hashes.length === 0) { console.error("no hashes"); process.exit(1); }

async function txInfo(hash: string): Promise<any> {
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const res = await fetch("https://preprod.koios.rest/api/v1/tx_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ _tx_hashes: [hash] }),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      if (res.ok && text.length > 2) return JSON.parse(text);
      console.log(`  attempt ${attempt}: HTTP ${res.status} body=${text.slice(0, 160)}`);
    } catch (e) {
      console.log(`  attempt ${attempt}: ${(e as Error).message.slice(0, 120)}`);
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return null;
}

for (const h of hashes) {
  console.log(`== ${h}`);
  const info = await txInfo(h);
  if (!info || !info[0]) { console.log("  NOT FOUND / unreachable after retries"); continue; }
  const t = info[0];
  console.log(`  CONFIRMED block_height=${t.block_height} epoch=${t.epoch_no} slot=${t.absolute_slot} fee=${t.fee} tx_size=${t.tx_size} timestamp=${t.tx_timestamp}`);
}

export {};
