// One-off preprod funding: admin -> agent 50 tADA (collateral headroom).
// Run: npx tsx scripts/fund-actors.ts
import { output, TxBuilder } from "@meshsdk/core";
import { mandateRuntime, submitAndWait } from "../src/mandate-node.js";

const runtime = await mandateRuntime();
const builder = new TxBuilder({ network: runtime.network, provider: runtime.provider });
const built = await builder.build(
  output({ address: runtime.agentAddress, value: { lovelace: 50_000_000n } }),
  { payer: runtime.adminWallet },
);
const hash = await submitAndWait(runtime.provider, built);
console.log(`agent funded: ${hash}`);
