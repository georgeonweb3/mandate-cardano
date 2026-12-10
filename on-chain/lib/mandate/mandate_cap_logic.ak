//// Mandate — `mandate_cap` delegated withdraw-0 script logic.
////
//// A stateful spender script for ContractsLibrary's Smart Wallet that caps the
//// wallet's lovelace outflow with three simultaneous limits:
////
////   1. a per-transaction cap (`per_tx_cap`),
////   2. a rolling-window cap (`window_cap` over any trailing `window_ms`),
////   3. a rolling sub-cap per recipient payment credential (`recipient_caps`).
////
//// The rolling window is a true sliding window, unlike the library's
//// fixed-bucket `lovelace_spending_period_limit`: state is the list of spend
//// records still inside the trailing window, so spending the full budget at
//// the end of one fixed bucket and again at the start of the next (the
//// boundary attack) is refused here.
////
//// Mutable state lives in the wallet datum's `spenders` map under this
//// script's own hash. Each record stores the validity-range upper bound of
//// the spend that created it (the latest time that spend could have
//// executed), which makes pruning conservative: a record stops counting only
//// once even its latest possible execution time is a full window behind the
//// new spend's earliest possible execution time.

use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Credential}
use cardano/assets.{AssetName, Lovelace}
use cardano/transaction.{Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal

/// One recorded outflow. `at_upper` is the validity-range upper bound (POSIX
/// ms) of the transaction that made the spend; `recipient` is the payment
/// credential that received `amount` lovelace. The wallet's own credential
/// marks the fee bucket: lovelace that left the wallet without reaching a
/// payout output (the transaction fee, when paid from wallet UTxOs).
pub type SpendRecord {
  at_upper: Int,
  amount: Int,
  recipient: Credential,
}

/// Mutable state: spend records inside the trailing window, oldest first.
pub type MandateState {
  history: List<SpendRecord>,
}

/// Hard bound on history length, so the wallet datum (copied into every
/// wallet UTxO) and the script's execution cost stay bounded. Pruning keeps
/// real histories far below this; hitting the bound refuses the spend.
pub const max_history_records: Int = 64

/// The initial state a wallet must store when adding this script: no spends.
pub fn initial_state_valid(data: Data) -> Bool {
  expect state: MandateState = data
  state.history == []
}

/// Whether the script parameters are usable: positive window, non-negative
/// caps, unique recipient keys with non-negative sub-caps, and the wallet
/// itself not listed as a recipient (its outputs are the continuation, not
/// payouts; listing it would silently do nothing).
pub fn params_valid(
  wallet: Credential,
  per_tx_cap: Lovelace,
  window_ms: Int,
  window_cap: Lovelace,
  recipient_caps: Pairs<Credential, Int>,
) -> Bool {
  let keys = pairs.keys(recipient_caps)
  and {
    per_tx_cap >= 0,
    window_ms > 0,
    window_cap >= 0,
    list.length(keys) == list.length(list.unique(keys)),
    list.all(recipient_caps, fn(pair) { pair.2nd >= 0 }),
    !list.has(keys, wallet),
  }
}

/// Validate one `Spend` against the mandate. Reads the current state from
/// the wallet input datum and the next state from the wallet output datum;
/// the next state must be exactly the pruned history plus this spend's
/// records, so no record can be dropped early or forged.
///
/// Accounting: `tx_spend` is the wallet's net lovelace outflow (NFT-bearing
/// inputs minus outputs at the wallet credential). Payouts are summed per
/// recipient payment credential over outputs not at the wallet credential.
/// The effective spend charged to the caps is `max(tx_spend, total_payouts)`:
/// co-funding a payout from outside the wallet cannot dilute the charge, and
/// a fee paid from the wallet is charged as spend (the fee bucket record).
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  per_tx_cap: Lovelace,
  window_ms: Int,
  window_cap: Lovelace,
  recipient_caps: Pairs<Credential, Int>,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect current: MandateState = withdrawal.own_withdrawal_data_in(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  expect next: MandateState = withdrawal.own_withdrawal_data(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  if params_valid(wallet, per_tx_cap, window_ms, window_cap, recipient_caps) {
    let tx_spend = net_outflow(self, wallet, wallet_token_name)
    let payouts = payout_totals(self, wallet)
    let total_payouts = sum_amounts(payouts)
    let effective_spend = if tx_spend > total_payouts {
      tx_spend
    } else {
      total_payouts
    }
    let pruned = prune(current.history, lower, window_ms)
    let new_records = spend_records(payouts, tx_spend, total_payouts, wallet, upper)
    let expected_next = list.concat(pruned, new_records)
    and {
      // The recorded time is the range upper bound; capping the range width
      // keeps that bound within one window of the lower bound, so a
      // far-future upper bound cannot be used to age records out early.
      upper - lower <= window_ms,
      lower <= upper,
      // Stored history must be well-formed (positive amounts, not dated
      // after this transaction). Transitions are exact, so this only ever
      // fires on a hand-crafted initial state that bypassed publish.
      list.all(
        current.history,
        fn(record) { record.amount > 0 && record.at_upper <= upper },
      ),
      list.length(expected_next) <= max_history_records,
      effective_spend <= per_tx_cap,
      sum_records(pruned) + effective_spend <= window_cap,
      list.all(
        payouts,
        fn(pair) {
          let sub_cap = when pairs.get_first(recipient_caps, pair.1st) is {
            Some(cap) -> cap
            None -> 0
          }
          sum_records_for(pruned, pair.1st) + pair.2nd <= sub_cap
        },
      ),
      next.history == expected_next,
    }
  } else {
    False
  }
}

/// Records still inside the trailing window at `lower`: a record counts iff
/// even its latest possible execution time (`at_upper`) is less than a full
/// window before this spend's earliest possible execution time (`lower`).
fn prune(
  history: List<SpendRecord>,
  lower: Int,
  window_ms: Int,
) -> List<SpendRecord> {
  list.filter(history, fn(record) { record.at_upper + window_ms > lower })
}

/// This spend's records, in first-seen recipient order over the outputs,
/// with the fee bucket record (wallet credential) last when the wallet paid
/// more than the payouts received. Zero-amount payouts produce no record.
fn spend_records(
  payouts: Pairs<Credential, Int>,
  tx_spend: Int,
  total_payouts: Int,
  wallet: Credential,
  at_upper: Int,
) -> List<SpendRecord> {
  let payout_records =
    list.filter_map(
      payouts,
      fn(pair) {
        if pair.2nd > 0 {
          Some(
            SpendRecord { at_upper, amount: pair.2nd, recipient: pair.1st },
          )
        } else {
          None
        }
      },
    )
  let fee = tx_spend - total_payouts
  if fee > 0 {
    list.concat(
      payout_records,
      [SpendRecord { at_upper, amount: fee, recipient: wallet }],
    )
  } else {
    payout_records
  }
}

/// Net lovelace gained per recipient payment credential: outputs minus
/// inputs at that credential, floored at zero, in first-seen output order.
/// Netting is what keeps payer change out of the accounting — change
/// returning to a credential that funded the transaction is not a payout —
/// while a credential that gains value it did not put in is charged for
/// exactly its gain, so co-funding a payout from outside the wallet cannot
/// dilute the charge. Outputs at the wallet credential are the
/// continuation (the core wallet already rejects NFT-less outputs there),
/// never payouts.
fn payout_totals(
  self: Transaction,
  wallet: Credential,
) -> Pairs<Credential, Int> {
  let output_totals =
    list.foldl(
      self.outputs,
      [],
      fn(output, acc) {
        let recipient = output.address.payment_credential
        if recipient == wallet {
          acc
        } else {
          add_amount(acc, recipient, assets.lovelace_of(output.value))
        }
      },
    )
  let input_totals =
    list.foldl(
      self.inputs,
      [],
      fn(input, acc) {
        let funder = input.output.address.payment_credential
        if funder == wallet {
          acc
        } else {
          add_amount(acc, funder, assets.lovelace_of(input.output.value))
        }
      },
    )
  list.filter_map(
    output_totals,
    fn(pair) {
      let funded = when pairs.get_first(input_totals, pair.1st) is {
        Some(amount) -> amount
        None -> 0
      }
      let net = pair.2nd - funded
      if net > 0 {
        Some(Pair(pair.1st, net))
      } else {
        None
      }
    },
  )
}

fn add_amount(
  totals: Pairs<Credential, Int>,
  recipient: Credential,
  amount: Int,
) -> Pairs<Credential, Int> {
  when totals is {
    [] -> [Pair(recipient, amount)]
    [Pair(head_recipient, head_amount), ..rest] ->
      if head_recipient == recipient {
        [Pair(head_recipient, head_amount + amount), ..rest]
      } else {
        [Pair(head_recipient, head_amount), ..add_amount(rest, recipient, amount)]
      }
  }
}

fn sum_amounts(totals: Pairs<Credential, Int>) -> Int {
  list.foldl(totals, 0, fn(pair, acc) { acc + pair.2nd })
}

fn sum_records(records: List<SpendRecord>) -> Int {
  list.foldl(records, 0, fn(record, acc) { acc + record.amount })
}

fn sum_records_for(records: List<SpendRecord>, recipient: Credential) -> Int {
  list.foldl(
    records,
    0,
    fn(record, acc) {
      if record.recipient == recipient {
        acc + record.amount
      } else {
        acc
      }
    },
  )
}

/// Net lovelace outflow at the wallet: the summed input value minus the
/// summed output value across the NFT-bearing UTxOs sitting at `wallet`.
/// NFT-less outputs at the wallet address are not wallet funds and are
/// ignored (the core wallet rejects them on Spend regardless).
fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Lovelace {
  let input = sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.lovelace_of(input) - assets.lovelace_of(output)
}
