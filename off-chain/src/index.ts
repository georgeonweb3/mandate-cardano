// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, ProtocolSettings } from "mandate-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "mandate-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./settings.js";

export * from "./mandate-state.js";
export {
  MandateWallet,
  STATELESS_DATA,
  WALLET_TOKEN_NAME,
  decodeWalletSpenders,
  deriveScripts,
  launchMandateSettings,
  mandateCapScript,
  type MandateCaps,
  type MandateDeployment,
  type MandateInput,
  type MandateProvider,
  type MandateScripts,
} from "./mandate.js";
export {
  KoiosCoreProvider,
  type KoiosNetwork,
  type KoiosRequestInit,
} from "./koios-core.js";
export {
  TESTNET_NETWORK_ID,
  browserDeposit,
  browserSpend,
  connectBrowserWallet,
  createBrowserMandate,
  listCip30Wallets,
  mandateDeploymentFromFrontend,
  paymentKeyHashOf,
  roleForKeyHash,
  signAndSubmit,
  type BrowserMandate,
  type BrowserTxResult,
  type BrowserWalletLike,
  type Cip30WalletInfo,
  type ConnectedWallet,
  type FrontendDeployment,
  type WalletRole,
} from "./browser.js";
