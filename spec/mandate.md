# Mandate — protocol spec

## Problem

An automated spender (AI agent, bot, payroll job) holding a Cardano signing
key can drain its wallet in one transaction if the key is compromised or the
agent is manipulated. Off-chain policy checks do not bind a key holder.
Mandate makes the ledger itself refuse spends outside a mandate the key
holder cannot change.

## Composition (ContractsLibrary Smart Wallet)

- The wallet is one NFT-bearing UTxO behind the Smart Wallet spending
  script.
- Floor: M-of-N member signatures from the Settings UTxO config. The agent
  key is ONE member; the demo uses threshold 1-of-2 (agent + admin), so the
  agent can initiate spends alone but cannot exceed the mandate.
- Delegated spender scripts (withdraw-0) run on every `Spend`:
  1. **`mandate_cap`** (new, this project): per-transaction cap, true
     rolling-window cap, and per-recipient rolling sub-caps. Stateful: the
     spend history lives in the wallet datum's `spenders` map under its own
     hash.
  2. **`full_recipient_allow_list`** (library): payouts only to named full
     addresses; its hidden-outflow guard rejects deposit/proposal/treasury
     leakage.
- The admin reconfigures via `UpdatePermissions`. The agent key is not the
  admin. Demo admin is a single key; the production posture is a 2-of-3
  multisig credential (stated plainly, not hidden).

## Why `mandate_cap` is new (vs library scripts)

The library ships `lovelace_spending_limit` (per-tx, stateless),
`lovelace_spending_period_limit` (fixed `[start, end)` buckets anchored to
POSIX multiples), and `spending_window` (minimum interval between spends).
Fixed buckets have a boundary hole: spend the full period budget at 23:59
and again at 00:01 — twice the intended cap inside two minutes.

`mandate_cap` uses a true rolling window. Its state is the list of spend
records inside the trailing window; a spend is admitted only if the per-tx
cap, the global rolling cap, and the recipient's rolling sub-cap all hold
after pruning expired records. The boundary attack is adversary row A2b: it
succeeds against a fixed-bucket script and is refused here.

## `mandate_cap` design

Parameters (compile-time, library idiom):

- `wallet: Credential`, `wallet_token_name: AssetName` — bind the script
  instance to the NFT-bearing wallet UTxO.
- `per_tx_cap: Int` — lovelace cap for any single transaction.
- `window_ms: Int` — rolling window length in POSIX ms (86_400_000 = 24h).
- `window_cap: Int` — lovelace cap over any rolling window.
- `recipient_caps: Pairs<Credential, Int>` — payment credential → rolling
  sub-cap. Recipients absent from the list have a sub-cap of 0 from this
  script; the library allow-list separately constrains full addresses.

Mutable state (the script's `Data` in the wallet datum):

- `MandateState { history: List<SpendRecord> }`
- `SpendRecord { at_upper: Int, amount: Int, recipient: Credential }`
- The initial state (checked at publish) is an empty history.
- History is bounded at 64 records; a spend that would exceed the bound is
  refused until older records expire out of the window.

`validate_withdraw`:

1. Read own state from the wallet input datum, next state from the wallet
   continuation datum.
2. The validity range must be finite on both ends and no wider than the
   window (the same anti-gaming rule as `spending_window`: recorded time is
   the range's upper bound).
3. Prune: a record counts against this spend iff
   `record.at_upper + window_ms > lower_bound` (conservative: recorded
   upper bounds).
4. `tx_spend` = net lovelace outflow over NFT-bearing wallet UTxOs
   (inputs − continuations). A recipient's payout is its **net gain**:
   outputs at its payment credential minus inputs from that credential,
   floored at zero (multiple outputs to one recipient are summed first).
   Netting keeps payer change out of the accounting — change returning to
   a credential that funded the transaction is not a payout — while a
   credential that gains value it did not put in is charged for its gain.
   The charged amount is `effective_spend = max(tx_spend, total_payouts)`,
   so co-funding a payout from another UTxO cannot dilute the charge.
5. Checks: history well-formed (amounts > 0, no future-dated records);
   `effective_spend <= per_tx_cap`; `pruned_total + effective_spend <=
   window_cap`; per recipient, `pruned_recipient_total + payout <=
   sub_cap`; next-history length ≤ 64.
6. Next state must equal `pruned ++ new_records` exactly — one record per
   recipient payout (first-seen output order), plus a fee record charged to
   the wallet credential when the wallet itself paid more than the payouts
   (e.g. the transaction fee). No dropped or forged records.
7. Removal: `UnregisterCredential` is accepted when the script is leaving
   the wallet (Close / UpdatePermissions path), via the library's
   `reference_publish`.

Edge cases:

- Token (non-ADA) outflows: `mandate_cap` governs lovelace only; asset
  movement is gated by the library's `asset_allow_list` if configured.
  Stated in the README limits.
- Fees: if the fee is paid from wallet UTxOs it counts against the caps
  (conservative). The demo builder pays fees from the agent's own UTxO, so
  mandate accounting stays clean; both paths are tested.
- A zero-outflow spend (e.g. a pure prune) is admitted and only prunes.

## Threat model

Attacker holds the agent member key (full compromise), no admin key.

| ID | Attack | Refused by |
|---|---|---|
| A1 | Over-cap single spend | per-tx / window cap |
| A2 | Split spends | rolling total fills, next refused |
| A2b | Boundary attack (spend at a fixed-bucket edge twice) | rolling window still counts the first spend |
| A3 | Unlisted recipient | allow-list + sub-cap 0 |
| A4 | Replayed / stale continuation datum | exact next-state equality |
| A5 | Agent reconfigures the mandate (`UpdatePermissions`) | admin-only path (wallet core) |
| A6 | Spend above a freshly lowered cap | new script parameters govern immediately |
| A7 | Exact-cap spend (fee pushes it over) | fee charged as spend |
| A8 | Double-spend of the wallet UTxO | second tx's inputs already consumed |
| A9 | Replay of a landed spend tx | duplicate tx; no second movement |
| A10 | Agent closes the wallet (burns the NFT) | admin-only path (wallet core) |
| A11 | Top-up then over-cap drain | caps bind regardless of balance source |
| A12 | Payee credential under a different full address | full-address allow-list |
| A13 | Future-dated history record | well-formed-history check + exact next-state equality |
| A14 | Truncated history (oldest record dropped) | exact next-state equality |
| A15 | Second wallet mint | one-shot seed already consumed |
| U1 | Unguarded baseline: sweep a plain UTxO | lands — no guard (the comparison number) |
| L1/L2 | Legitimate spends (under cap; after admin raise) | land |

## Admin reconfiguration semantics

Caps live in script parameters, so changing them deploys a new script
instance; the admin swaps it via `UpdatePermissions` (unregister old,
publish new). History resets on swap (new script hash, fresh state). This
is admin-only and the new cap binds immediately; the reset cannot exceed
the new cap. Documented as a known semantic; continuity-preserving
config-in-`Data` is future work.

## Demo parameters

- Per-tx cap 5 tADA, window cap 5 tADA, payee sub-cap 5 tADA; wallet funded
  with 100 tADA on devnet, 1,000 tADA for the preprod adversary run (the
  headline: an unguarded 1,000 tADA UTxO is swept in one transaction;
  the mandate wallet's maximum extractable per window is the 5 tADA cap).
- Window: 24h in production posture. The preprod demo uses a 1-hour window
  so the full adversary table (including A2b) runs inside one session; the
  devnet run uses a 60-second window. The window is a parameter, stated
  wherever results are reported.

## Real vs simulated

- Real: preprod chain, deployed validators, Blockfrost provider, test ADA.
- Simulated: the "agent" is a scripted spender holding a real member key;
  the admin is a single key in the demo (a multisig credential is the
  production posture).
