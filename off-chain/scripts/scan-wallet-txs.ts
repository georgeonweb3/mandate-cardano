const addr = "addr_test1qpwt7us26cd4qz4x6d4cc6qxfgwpmx786aycg5nm58weh8t2rs9hgsc8khwg742talm9lett47gx553ca2e5wgxp566qhtqyga";
for (let i = 1; i <= 10; i++) {
  try {
    const res = await fetch("https://preprod.koios.rest/api/v1/address_txs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ _addresses: [addr], _after_block_height: 5513900 }), signal: AbortSignal.timeout(60000) });
    const text = await res.text();
    if (res.ok && text.length > 2) { const txs = JSON.parse(text); for (const t of txs) console.log(`${t.block_height} ${t.tx_hash}`); break; }
    console.log(`attempt ${i} HTTP ${res.status}`);
  } catch (e) { console.log(`attempt ${i} ${(e as Error).message.slice(0,80)}`); }
  await new Promise(r => setTimeout(r, 15000));
}
export {};
