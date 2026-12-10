//// Mandate — `mandate_cap` delegated withdraw-0 validator.
////
//// Composes into ContractsLibrary's Smart Wallet as a spender script: the
//// wallet's M-of-N floor decides *who* may initiate a spend, this script
//// decides *how much* may leave, to whom, and how fast — per-transaction
//// cap, rolling-window cap, and per-recipient rolling sub-caps, enforced
//// by the ledger on every Spend. See `mandate/mandate_cap_logic` for the
//// accounting rules and `spec/mandate.md` for the threat model.
////
//// Caps are compile-time parameters. The admin reconfigures the mandate by
//// deploying a new instance and swapping it in with `UpdatePermissions`
//// (remove + re-publish); the agent key cannot do this. A swap starts a
//// fresh history under the new caps — the new cap binds immediately.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use mandate/mandate_cap_logic

validator mandate_cap(
  wallet: Credential,
  wallet_token_name: AssetName,
  per_tx_cap: Int,
  window_ms: Int,
  window_cap: Int,
  recipient_caps: Pairs<Credential, Int>,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    mandate_cap_logic.validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      per_tx_cap,
      window_ms,
      window_cap,
      recipient_caps,
    )
  }

  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      mandate_cap_logic.initial_state_valid,
    )
  }

  else(_) {
    fail
  }
}
