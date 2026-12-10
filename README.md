# Mandate — an agent spend guard for Cardano

Mandate lets an automated spender (AI agent, bot, payroll job) hold a real
signing key without being able to drain its wallet. The wallet is a
ContractsLibrary Smart Wallet; two delegated spender scripts narrow what a
member signature can do:

- **`mandate_cap`** (new, this project): per-transaction cap, true
  rolling-window cap, and per-recipient rolling sub-caps, with the spend
  history carried in the wallet datum.
- **`full_recipient_allow_list`** (ContractsLibrary): payouts only to named
  addresses.

The headline proof: hand the attacker the agent's real signing key on
preprod. Six attacks, all refused by the ledger. **0 lovelace extracted
above the mandate** — versus 100 tADA from an unguarded wallet in one
transaction. Full spec: [spec/mandate.md](spec/mandate.md). Dated proof
log: [PROOF.md](PROOF.md).

## Team

- Team **Mandate** — George Agbe (georgeterlumun3@gmail.com), solo.

## Deployed on preprod

| Contract | Address / policy |
|---|---|
| Smart Wallet script | _filled at deploy_ |
| Settings (M-of-N config) | _filled at deploy_ |
| `mandate_cap` (demo instance) | _filled at deploy_ |
| `full_recipient_allow_list` | _filled at deploy_ |
| Wallet NFT policy | _filled at deploy_ |

The same addresses are in [frontend/deployment.json](frontend/deployment.json),
which the frontend reads.

## Adversary proof (preprod)

The adversary table with tx hashes lands in [PROOF.md](PROOF.md) (written by
`npm run mandate -- adversary`) and renders live in the frontend. Attacks:
A1 single 50 tADA drain · A2 split drain of 1 tADA payments · A3 payment to
an unlisted stranger · A4 stale-datum replay (forged empty history) · A5
agent tries to raise its own cap · A6 spend after the admin lowers the cap.
Legitimate payments L1/L2 must land.

## Quick start

```sh
just build   # on-chain (Aiken) + off-chain (MeshJS)
just test    # Aiken tests + off-chain unit tests + devnet e2e
```

Run the frontend against preprod (one command):

```sh
just frontend   # http://localhost:4173 — live wallet state + spend simulator
```

Deploy and run the adversary proof on preprod:

```sh
cp .env.example .env                 # CARDANO_NETWORK=preprod; Blockfrost id or Koios
cp off-chain/.env.local.example off-chain/.env.local   # test-wallet mnemonics
cd off-chain
npm run mandate -- init              # settings + wallet mint + 100 tADA deposit
npm run mandate -- state             # caps, window usage, history
npm run mandate -- adversary         # writes ../PROOF.md + ../frontend/proof.json
```

## How it works

1. The admin launches a Settings instance holding the wallet's M-of-N
   member config, then mints the wallet NFT. Both spender scripts are
   published (registered) in the mint transaction.
2. Anyone can deposit. Only member signatures can spend, and every spend
   must also pass both spender scripts.
3. `mandate_cap` reads its spend history from the wallet datum, prunes
   records older than the rolling window, and checks three caps against
   the spend's **net-gain accounting**: a recipient is charged its outputs
   minus its inputs (payer change is not a payout; co-funding cannot
   dilute the charge), and the transaction fee — paid by the wallet — is
   charged as spend. The continuation datum must carry exactly the next
   history, so a stale or forged history fails the exact-equality check.
4. The admin reconfigures by swapping script instances through
   `UpdatePermissions`. Caps are compile-time parameters; history resets
   on swap and the new cap binds immediately. The agent key cannot do
   this: `UpdatePermissions` needs the admin's signature.

## What is new here

ContractsLibrary already ships per-tx limits, fixed-period caps, and
recipient lists. `mandate_cap` adds the missing piece: a **true
rolling-window cap**. Fixed-period caps have a boundary hole (spend the
full budget at 23:59 and again at 00:01); a rolling window does not.
Per-recipient rolling sub-caps, net-gain accounting, and the exact
next-state equality are also new. Everything else — the wallet core, the
Settings config, the allow-list, the MeshJS builders — is
ContractsLibrary, used as documented.

## Limits (honest list)

- `mandate_cap` governs lovelace only. Token outflows need the library's
  `asset_allow_list` alongside it.
- History is bounded at 64 records; at the bound, spends wait for records
  to expire.
- Cap changes reset history (new script instance). The new cap binds
  immediately; continuity-preserving config is future work.
- Demo admin is a single key. Production posture: 2-of-3 multisig
  credential as admin.
- Demo window is 1 hour on preprod so the adversary table runs in one
  session; the production window is 24h. The window is a parameter.
- The frontend is a read-only dashboard plus a client-side spend
  simulator running the same state machine; signing happens through the
  CLI with the agent key.

## Real vs simulated

Real: preprod chain, deployed validators, test ADA, script evaluation by
the ledger. Simulated: the "agent" is a scripted spender holding a real
member key; the admin is a single key in the demo.

## Process and AI tooling disclosure

This entry was built by George Agbe (solo) during the hackathon period
(Dec 10–13, 2026), working with AI coding assistants (Muse) under his
direction: the assistants wrote and tested code, ran the toolchain, and
drafted documentation, and George reviewed and owns the result. The
protocol design, the adversary eval, and every design decision recorded
in `spec/mandate.md` are the entry's own work, produced in-window; the
first commit is the untouched cardano-init scaffold, and everything after
it was built for this hackathon. Open-source components used as-is are
identified above (ContractsLibrary Smart Wallet, Settings, and
`full_recipient_allow_list`; Aiken stdlib and fuzz; MeshJS).

## cardano-init / ContractsLibrary feedback (DX notes)

Concrete friction found while building, recorded for the DevX program:

- `cardano-init doctor` was clean and the scaffold's `just build` /
  `just test` passed out of the box — the fastest path to a green Cardano
  project we have used.
- The scaffold generates for the **preview** network by default; this
  hackathon requires **preprod**. One line in `.env` flips it, but a
  `--network` flag (or a doctor warning when the generated network
  differs from a stated target) would save a debugging round.
- The devnet test leg keys off `yaci-devkit` being on PATH; with the
  devkit installed off-PATH the leg skips silently instead of reporting
  "devnet not run". A visible skip reason in the test summary would make
  CI/local differences obvious.
- MeshJS's bundled Koios provider could not be used as-is from Node
  (auth header sent as `Bearer undefined` in base-URL form; transport
  failures in network form). This repo ships a small fetch-based Koios
  provider (`off-chain/src/koios-fetch.ts`) so the frontend and CLI run
  against preprod with no API key; a working keyless Koios path in the
  scaffold would remove that work for every team.
- ContractsLibrary's Smart Wallet spec made the composition obvious —
  the delegated withdraw-0 script model is exactly what `mandate_cap`
  plugs into. The one sharp edge: caps as compile-time parameters mean
  a cap change swaps script instances and resets history (documented in
  Limits above); a datum-carried config option would help guard-style
  compositions.

## Repository layout

- `on-chain/` — Aiken validators (`mandate_cap` + library composition).
- `off-chain/` — MeshJS builders, state mirror, CLI, adversary harness.
- `frontend/` — zero-dependency preprod dashboard + spend simulator.
- `spec/` — protocol spec.
