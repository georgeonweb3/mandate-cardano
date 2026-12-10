// Offline derivation of tonight's scaffold Settings identifiers from
// settings.json (pure script hashing, no network).
import { loadDeployment } from "../src/node.js";
import { settingsRefFor } from "../src/settings.js";

const deployment = loadDeployment();
if (!deployment) { console.error("no settings.json"); process.exit(1); }
const ref = settingsRefFor(deployment, 0);
console.log(`settings seed: ${deployment.seedUtxo.txHash}#${deployment.seedUtxo.outputIndex}`);
console.log(`settings policyId: ${ref.policyId}`);
console.log(`settings tokenName: ${ref.tokenName}`);
console.log(`settings address: ${ref.address}`);
export {};
