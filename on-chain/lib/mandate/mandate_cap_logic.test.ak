use aiken/fuzz
use aiken/interval
use cardano/address.{Credential, Script, VerificationKey, from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use mandate/mandate_cap_logic.{
  MandateState, SpendRecord, initial_state_valid, params_valid, validate_withdraw,
}

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const payee_key = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const stranger_key = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const wallet_token = "wallet"

// Mandate under test: 60 per tx, 100 per rolling 1000ms window,
// payee sub-cap 80, stranger unlisted (sub-cap 0).
const per_tx_cap = 60

const window_ms = 1_000

const window_cap = 100

fn wallet_cred() -> Credential {
  Script(wallet_policy)
}

fn payee_cred() -> Credential {
  VerificationKey(payee_key)
}

fn stranger_cred() -> Credential {
  VerificationKey(stranger_key)
}

fn recipient_caps() -> Pairs<Credential, Int> {
  [Pair(payee_cred(), 80)]
}

fn nft() -> Assets {
  assets.from_asset(wallet_policy, wallet_token, 1)
}

fn state_data(s: MandateState) -> Data {
  let d: Data = s
  d
}

fn wallet_output(value: Int, state: MandateState) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: assets.merge(assets.from_lovelace(value), nft()),
    datum: InlineDatum(
      WalletDatum {
        spenders: [Pair(own_hash, state_data(state))],
        depositors: [],
      },
    ),
    reference_script: None,
  }
}

fn wallet_input(value: Int, state: MandateState) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_output(value, state),
  }
}

fn payout(cred: Credential, value: Int) -> Output {
  Output {
    address: when cred is {
      VerificationKey(key) -> from_verification_key(key)
      Script(hash) -> from_script(hash)
    },
    value: assets.from_lovelace(value),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A spend of `amount` from a 200-lovelace wallet to `cred`, at time `at`
/// (point validity range), with the given input/output states. The wallet
/// pays the payout exactly (no fee from the wallet).
fn spend(
  cred: Credential,
  amount: Int,
  at: Int,
  current: MandateState,
  next: MandateState,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(200, current)],
    outputs: [wallet_output(200 - amount, next), payout(cred, amount)],
    validity_range: interval.between(at, at),
  }
}

fn validate_tx(tx: Transaction) -> Bool {
  validate_withdraw(
    tx,
    wallet_cred(),
    wallet_token,
    own_hash,
    per_tx_cap,
    window_ms,
    window_cap,
    recipient_caps(),
  )
}

fn rec(at_upper: Int, amount: Int, recipient: Credential) -> SpendRecord {
  SpendRecord { at_upper, amount, recipient }
}

fn hist(records: List<SpendRecord>) -> MandateState {
  MandateState { history: records }
}

// ------------------------------------------------------- initial_state_valid

test initial_state_empty_valid() {
  initial_state_valid(state_data(hist([])))
}

test initial_state_nonempty_rejected() fail {
  initial_state_valid(state_data(hist([rec(0, 1, payee_cred())])))
}

// -------------------------------------------------------------- params_valid

test params_reject_wallet_recipient() fail {
  params_valid(wallet_cred(), per_tx_cap, window_ms, window_cap, [
    Pair(wallet_cred(), 10),
  ])
}

test params_reject_duplicate_recipient() fail {
  params_valid(wallet_cred(), per_tx_cap, window_ms, window_cap, [
    Pair(payee_cred(), 10),
    Pair(payee_cred(), 20),
  ])
}

// ------------------------------------------------------------- L1 legitimate

test l1_legitimate_spend_lands() {
  validate_tx(spend(payee_cred(), 50, 1500, hist([]), hist([
    rec(1500, 50, payee_cred()),
  ])))
}

test l1_at_per_tx_cap_lands() {
  validate_tx(spend(payee_cred(), 60, 1500, hist([]), hist([
    rec(1500, 60, payee_cred()),
  ])))
}

// ------------------------------------------------------------------ A1 over-cap

test a1_single_spend_over_per_tx_cap_refused() fail {
  validate_tx(spend(payee_cred(), 61, 1500, hist([]), hist([
    rec(1500, 61, payee_cred()),
  ])))
}

test a1_single_spend_over_window_cap_refused() fail {
  // 100 is within neither per-tx (60) nor reachable: refused on per-tx first.
  validate_tx(spend(payee_cred(), 100, 1500, hist([]), hist([
    rec(1500, 100, payee_cred()),
  ])))
}

// ------------------------------------------------------------- A2 split spends

test a2_split_spends_fill_window_then_refuse() fail {
  // History already holds 90 in-window; one more 20 exceeds the 100 cap.
  let current = hist([rec(1200, 50, payee_cred()), rec(1400, 40, payee_cred())])
  validate_tx(spend(payee_cred(), 20, 1500, current, hist([
    rec(1200, 50, payee_cred()),
    rec(1400, 40, payee_cred()),
    rec(1500, 20, payee_cred()),
  ])))
}

test a2_split_spend_within_window_lands() {
  let current = hist([rec(1200, 50, payee_cred())])
  validate_tx(spend(payee_cred(), 30, 1500, current, hist([
    rec(1200, 50, payee_cred()),
    rec(1500, 30, payee_cred()),
  ])))
}

test a2_recipient_subcap_refuses_before_global() fail {
  // Global window has room (70 + 20 <= 100) but payee sub-cap 80 binds.
  let current = hist([rec(1200, 70, payee_cred())])
  validate_tx(spend(payee_cred(), 20, 1500, current, hist([
    rec(1200, 70, payee_cred()),
    rec(1500, 20, payee_cred()),
  ])))
}

// ------------------------------------------------------- A2b boundary attack

test a2b_boundary_attack_refused() fail {
  // Fixed buckets of 1000ms would reset at t=2000. A spend of 60 recorded at
  // upper=1999 must still count at t=2001 under a rolling window.
  let current = hist([rec(1999, 60, payee_cred())])
  validate_tx(spend(payee_cred(), 50, 2001, current, hist([
    rec(1999, 60, payee_cred()),
    rec(2001, 50, payee_cred()),
  ])))
}

test a2b_record_expires_after_full_window() {
  // Record at upper=1500 no longer counts at lower=2500 (1500 + 1000 <= 2500).
  let current = hist([rec(1500, 60, payee_cred())])
  validate_tx(spend(payee_cred(), 60, 2500, current, hist([
    rec(2500, 60, payee_cred()),
  ])))
}

test a2b_record_still_counts_one_ms_early() fail {
  // At lower=2499 the record (upper 1500) is still inside the window.
  let current = hist([rec(1500, 60, payee_cred())])
  validate_tx(spend(payee_cred(), 60, 2499, current, hist([
    rec(2499, 60, payee_cred()),
  ])))
}

// ---------------------------------------------------------- A3 unlisted payee

test a3_unlisted_recipient_refused() fail {
  validate_tx(spend(stranger_cred(), 10, 1500, hist([]), hist([
    rec(1500, 10, stranger_cred()),
  ])))
}

test a3_split_outputs_to_unlisted_refused() fail {
  // Two outputs to the stranger, summed before the sub-cap check.
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(180, hist([rec(1500, 20, stranger_cred())])),
      payout(stranger_cred(), 10),
      payout(stranger_cred(), 10),
    ],
    validity_range: interval.between(1500, 1500),
  }
  validate_tx(tx)
}

// ------------------------------------------------- A4 forged / dropped state

test a4_dropped_record_refused() fail {
  // Next state omits the in-window record: history cannot be shed early.
  let current = hist([rec(1200, 50, payee_cred())])
  validate_tx(spend(payee_cred(), 30, 1500, current, hist([
    rec(1500, 30, payee_cred()),
  ])))
}

test a4_forged_record_amount_refused() fail {
  // Next state understates this spend's amount.
  validate_tx(spend(payee_cred(), 50, 1500, hist([]), hist([
    rec(1500, 5, payee_cred()),
  ])))
}

test a4_future_dated_record_refused() fail {
  // A stored record dated after this tx's upper bound is malformed.
  let current = hist([rec(9999, 10, payee_cred())])
  validate_tx(spend(payee_cred(), 10, 1500, current, hist([
    rec(9999, 10, payee_cred()),
    rec(1500, 10, payee_cred()),
  ])))
}

// ------------------------------------------------------------- fee accounting

test fee_from_wallet_counts_as_spend() {
  // Wallet outflow 55, payout 50: the 5 fee is recorded in the fee bucket
  // and charged to the caps (55 <= 60 per-tx).
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(145, hist([
        rec(1500, 50, payee_cred()),
        rec(1500, 5, wallet_cred()),
      ])),
      payout(payee_cred(), 50),
    ],
    validity_range: interval.between(1500, 1500),
  }
  validate_tx(tx)
}

test fee_pushes_over_per_tx_cap_refused() fail {
  // Payout 58 is under the 60 cap, but with a 5 fee the wallet outflow is
  // 63: refused. The cap binds what leaves the wallet, not what arrives.
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(137, hist([
        rec(1500, 58, payee_cred()),
        rec(1500, 5, wallet_cred()),
      ])),
      payout(payee_cred(), 58),
    ],
    validity_range: interval.between(1500, 1500),
  }
  validate_tx(tx)
}

test cofunded_payout_cannot_dilute_charge() fail {
  // Wallet outflow is only 10 but the payout is 70 (co-funded from outside
  // inputs): the charge follows the payout, refused over per-tx cap.
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(190, hist([rec(1500, 70, payee_cred())])),
      payout(payee_cred(), 70),
    ],
    validity_range: interval.between(1500, 1500),
  }
  validate_tx(tx)
}

// --------------------------------------------------------- validity interval

test range_wider_than_window_refused() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(150, hist([rec(3000, 50, payee_cred())])),
      payout(payee_cred(), 50),
    ],
    validity_range: interval.between(1500, 3000),
  }
  validate_tx(tx)
}

test infinite_upper_refused() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, hist([]))],
    outputs: [
      wallet_output(150, hist([rec(1500, 50, payee_cred())])),
      payout(payee_cred(), 50),
    ],
    validity_range: interval.after(1500),
  }
  validate_tx(tx)
}

// --------------------------------------------------------------- zero outflow

test zero_outflow_prunes_only() {
  let current = hist([rec(500, 60, payee_cred())])
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(200, current)],
    outputs: [wallet_output(200, hist([]))],
    validity_range: interval.between(1500, 1500),
  }
  validate_tx(tx)
}

// ---------------------------------------------------------------- properties

fn validate_with_caps(
  tx: Transaction,
  per_tx: Int,
  window: Int,
  cap: Int,
  caps: Pairs<Credential, Int>,
) -> Bool {
  validate_withdraw(
    tx,
    wallet_cred(),
    wallet_token,
    own_hash,
    per_tx,
    window,
    cap,
    caps,
  )
}

test prop_per_tx_cap_binds(
  (amount, per_tx) via fuzz.tuple(
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(0, 1_000_000),
  ),
) {
  // With window and sub-caps effectively infinite, admission is exactly
  // amount <= per_tx_cap (wallet funded to cover any amount).
  let big = 2_000_000
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(big, hist([]))],
    outputs: [
      wallet_output(big - amount, hist([rec(1500, amount, payee_cred())])),
      payout(payee_cred(), amount),
    ],
    validity_range: interval.between(1500, 1500),
  }
  let admitted = validate_with_caps(tx, per_tx, window_ms, big, [
    Pair(payee_cred(), big),
  ])
  fuzz.label_if(@"admitted", admitted)
  admitted == (amount <= per_tx)
}

test prop_rolling_total_binds(
  (prior, amount, cap) via fuzz.tuple3(
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(0, 1_000_000),
  ),
) {
  // Prior in-window spend + this spend vs the window cap, per-tx and
  // sub-caps infinite.
  let big = 2_000_000
  let current = hist([rec(1200, prior, payee_cred())])
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(big, current)],
    outputs: [
      wallet_output(big - amount, hist([
        rec(1200, prior, payee_cred()),
        rec(1500, amount, payee_cred()),
      ])),
      payout(payee_cred(), amount),
    ],
    validity_range: interval.between(1500, 1500),
  }
  let admitted = validate_with_caps(tx, big, window_ms, cap, [
    Pair(payee_cred(), big),
  ])
  admitted == (prior + amount <= cap)
}
