// Koios keyless-route proof through the scaffold's own wiring:
// loadEnv (../.env CARDANO_NETWORK=preprod + .env.local MNEMONIC) →
// createProvider (KoiosFetchProvider, no key) → latest block, protocol
// parameters, cost models, wallet UTxOs and balance. Read-only; submits
// nothing. Run from off-chain/: npx tsx scripts/koios-proof.ts
import { createProvider, createWalletFromEnv, loadEnv } from "../src/node.js";

const result = loadEnv();
if (!result.ok) {
  console.error(`env incomplete, missing: ${result.missing.join(", ")}`);
  process.exit(1);
}
const env = result.env;
console.log(`network=${env.network} provider=${env.provider.kind}`);

const provider = createProvider(env.provider);

const block = await provider.fetchLatestBlock();
console.log(`block: height=${block.height} slot=${block.slot} hash=${block.hash}`);

const params = await provider.fetchProtocolParameters(block.epoch);
console.log(
  `params: minFeeA=${params.minFeeA} minFeeB=${params.minFeeB} maxTxSize=${params.maxTxSize} coinsPerUtxoSize=${params.coinsPerUtxoSize} priceMem=${params.priceMem} priceStep=${params.priceStep}`,
);

const costModels = await provider.fetchCostModels(block.epoch);
console.log(
  `costModels: ${costModels.length} languages, sizes ${costModels.map((c) => c.length).join("/")}`,
);

const { wallet } = await createWalletFromEnv(env);
const address = await wallet.getChangeAddress();
console.log(`wallet change address: ${address}`);

const utxos = await provider.fetchAddressUTxOs(address);
let lovelace = 0n;
for (const u of utxos) {
  for (const a of u.output.amount) {
    if (a.unit === "lovelace") lovelace += BigInt(a.quantity);
  }
}
console.log(
  `wallet: ${utxos.length} UTxO(s), balance ${lovelace} lovelace (${Number(lovelace) / 1e6} tADA)`,
);
for (const u of utxos) {
  console.log(
    `  utxo ${u.input.txHash}#${u.input.outputIndex}: ${u.output.amount.map((a) => `${a.quantity} ${a.unit}`).join(", ")}`,
  );
}
console.log("RESULT: Koios keyless route WORKS through scaffold wiring");
