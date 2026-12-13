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
preprod, against a wallet holding 1,000 tADA. Fifteen attacks, every
out-of-mandate one refused — state-forgery attacks (A4/A13/A14) in
validator script evaluation, cap breaches by the same accounting the
validator enforces before signing, admin-only actions unsigned because
the agent key cannot sign them (tier split in [PROOF.md](PROOF.md)).
**0 lovelace extracted above the mandate** — maximum extractable per
rolling window is the 5 tADA cap — versus 1,000 tADA swept from an unguarded wallet in one
transaction. Full spec: [spec/mandate.md](spec/mandate.md). Dated proof
log: [PROOF.md](PROOF.md).

## Team

- Team **Mandate Wallet** — George Agbe (georgeterlumun3@gmail.com), solo.

## Deployed on preprod

| Contract | Address / policy |
|---|---|
| Smart Wallet (wallet UTxO) | `addr_test1wqhdcggjm7rr8k84xpmq58yns9ruex6lp485rukmelsrkugamwngc` |
| Settings (M-of-N config) | `addr_test1wz4cryyav6jz4gfj49ethf8t4gmnutkq2fm4fnvyyaze8dqd72664` |
| `mandate_cap` (demo instance) | script hash `d76f76e3673c55e4c317bb77df5bf6584ad981284c12084ef8c584aa` |
| `full_recipient_allow_list` | script hash `c752aa60e373dbb0c84a50be985396e7a0ae6392b1dbcac6ce7de9e6` |
| Wallet NFT policy | `2edc2112df8633d8f530760a1c938147cc9b5f0d4f41f2dbcfe03b71` (token name `mandate-wallet`) |

Deployed Dec 10, 2026: settings seed
`a712979632af576185f9170c1e816e141a1230c3f63a89eb3b32da442fac0559#1`,
wallet seed
`5a0869467d3e0b7dccd99d4c574fa9a941d96a03ce6845cfa3bde806dd009ec7#1`.
Demo mandate: per-tx cap 5 tADA, rolling window cap 5 tADA over a
1-hour window (24h in production posture), payee sub-cap 5 tADA.

The same addresses are in [frontend/deployment.json](frontend/deployment.json),
which the frontend reads.

### Scaffold deploy proof (Dec 10, 2026 night)

The cardano-init scaffold flow (contracts-library Settings + gift card)
deployed end to end on preprod via the keyless Koios route, from the funded
wallet `addr_test1qpwt7us26cd4qz4x6d4cc6qxfgwpmx786aycg5nm58weh8t2rs9hgsc8khwg742talm9lett47gx553ca2e5wgxp566qhtqyga`:

| Step | Tx | State |
|---|---|---|
| Settings launch (`settings-init`) | [`c067053e…7923e8`](https://preprod.cardanoscan.io/transaction/c067053e11dc57d20755c882c48de6a23b01ed3a3a0d49af33022b4cb27923e8) | confirmed, block 5513908 |
| Gift card create `mandate-proof`, 2 tADA | [`060d2dfe…59ddc`](https://preprod.cardanoscan.io/transaction/060d2dfed3cf77618784027e237ad7e943b7e0ebd002af9f876aa827a5d59ddc) | confirmed, block 5513961 |
| Gift card redeem | [`353ceff1…34b06`](https://preprod.cardanoscan.io/transaction/353ceff16f6149ba6afbf630cc2e05deb81132d74929891d02c94cdde8f34b06) | confirmed, block 5514121 |

Scaffold Settings instance: address
`addr_test1wptnls4mmhamp89exd9alx8qh8y90t7zltre6qznlppf0jc5f7akh`, NFT policy
`573fc2bbddfbb09cb9334bdf98e0b9c857afc2fac79d0053f84297cb` (token `settings`),
seed `c5b048f08634cadcf07f080bf913fbf8254ae7b427dcc84083393e715b9f3392#1`
(record: [off-chain/settings.json](off-chain/settings.json)). Same-night
verification: `just build` + `just test` green (Aiken 232 checks, off-chain
23 passed that night; final bar is 41, see below); Koios keyless proof read block 5513899 with 3 cost-model
languages and the wallet at 7,939.53 tADA. Verify any tx with
`cd off-chain && npx tsx scripts/verify-txs.ts <txHash>` (Koios `tx_info`).

## Adversary proof (preprod)

The adversary table with tx hashes lands in [PROOF.md](PROOF.md) (written by
`npm run mandate -- adversary`) and renders live in the frontend. Fifteen
attacks: A1 single 50 tADA drain · A2 split drain · A3 unlisted stranger ·
A4 stale-datum replay · A5 agent raises its own cap · A6 spend above a
lowered cap · A7 exact-cap spend (fee pushes over) · A8 double-spend ·
A9 replay of a landed tx · A10 agent closes the wallet · A11 top-up then
drain · A12 payee credential under a different full address · A13
future-dated history · A14 truncated history · A15 second mint. Plus U1,
the unguarded baseline (same key, plain UTxO, 1,000 tADA swept in one
transaction), and legitimate payments L1/L2/A6b that must land. The
fixed-bucket boundary attack (A2b) is covered in the Aiken test suite,
where time is controllable.

## Real vs simulated

| Layer | Real | Simulated / limited |
|---|---|---|
| Chain | Cardano preprod; real validator execution; refusal evidence is tiered in PROOF.md (script-evaluation rejections, pre-signing cap refusals, unsigned admin-only attempts) plus landed tx hashes | Not mainnet; tADA has no value |
| Mandate enforcement | Validator-enforced caps, allow-list, exact next-state equality | Rolling-window accounting is datum-state based; concurrent spends serialize on the wallet UTxO (named weakness) |
| Agent | Attacker holds the agent's real member key | The agent is a scripted spender, not a live LLM (by design: the validator is the guard) |
| Admin | Real key, real `UpdatePermissions` swaps | Single key in the demo; production posture is a 2-of-3 multisig credential |
| Provider | Koios keyless reads/submit on preprod (Blockfrost optional) | Faucet tADA only |

## Quick start

```sh
just build   # on-chain (Aiken) + off-chain (MeshJS)
just test    # Aiken tests + off-chain unit tests + devnet e2e
```

Run the frontend against preprod (one command):

```sh
just frontend   # http://localhost:4173 — live wallet state, spend simulator,
                # CIP-30 wallet connect + browser-signed deposit/spend
```

Hosted frontend (GitHub Pages, same static files):
https://georgeonweb3.github.io/mandate-cardano/

### Demo (two minutes, no wallet needed)

1. Open the hosted frontend above. The dashboard reads the live preprod
   wallet state (balance, rolling-window usage, spend history from the
   wallet datum) through the keyless Koios provider.
2. In **Simulate a spend**, try 50 ADA to the approved payee: refused
   (over the per-transaction cap). Try 2 ADA: lands inside the mandate.
   The simulator runs the exact state machine the validator enforces,
   fee charged as spend.
3. Scroll to **Adversary proof (preprod)**: the recorded 15-attack run
   (A1–A15 refused, L1/A6b/L2 landed, Σ extracted above the mandate = 0)
   with the same evidence as [PROOF.md](PROOF.md).
4. With a CIP-30 wallet on Preprod (Eternl/Lace/Yoroi), connect and use
   the browser-signed deposit/spend buttons; landed proof txs through
   this code path are tabled below.

![Frontend wallet UI: CIP-30 connect, browser-signed deposit and spend](docs/screenshots/frontend-wallet-ui.png)

![Adversary proof table rendered in the frontend](docs/screenshots/adversary-proof.png)

![Pitch PDF, page 1 (full pitch: pitch/pitch.pdf)](docs/screenshots/pitch-page-1.png)

Screenshots captured Dec 11, 2026 from the local serve of the same
static files the hosted copy ships; the live balance and history load
in-browser from Koios on the hosted page.

### Browser wallet flow (CIP-30)

The frontend connects a CIP-30 wallet extension (`window.cardano`, via
Mesh `BrowserWallet`), shows the connected address, network and mandate
role (agent / admin / payee / visitor, derived from the deployment's
member set), and builds deposit/spend transactions with the same
`MandateWallet` builders the CLI uses (`off-chain/src/browser.ts`).
Transactions are signed inside the extension and submitted through the
keyless Koios provider; anyone may deposit, only a member key may spend,
and out-of-mandate spends are refused before signing (the validator
refuses them again at script evaluation).

Landed proof through this exact code path on preprod (Dec 11, 2026;
`off-chain/scripts/browser-flow-proof.ts` drives `browser.ts` with a
CIP-30-shaped adapter because the build VM's browser cannot install
wallet extensions — everything after `enable()` is the browser path):

| Step | Tx | Result |
|---|---|---|
| Deposit 2 tADA (admin wallet) | [`116ce431…b0273`](https://preprod.cardanoscan.io/transaction/116ce4315de6994fd9cc9a22d707b49c7452c0266768e677041edd83332b0273) | confirmed |
| Spend 2 tADA to payee (agent key; 0.82 tADA fee charged as spend) | [`b51395d3…fa5`](https://preprod.cardanoscan.io/transaction/b51395d3e8ec80d7f55fcdf6c1d4d47db643f5f6e119bf3d217e516a9cdf2fa5) | confirmed |
| Spend 50 tADA (same path) | — | refused: over the per-transaction cap, nothing signed |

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
- The frontend's spend path pays the single approved payee (the
  allow-list's demo configuration); a production UI would list every
  allow-listed recipient. Browser signing needs a CIP-30 extension on
  Preprod; the dashboard and simulator work without one.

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
  provider (`off-chain/src/koios-core.ts`, with a Node twin in
  `koios-fetch.ts`) so the frontend and CLI run against preprod with no
  API key; a working keyless Koios path in the scaffold would remove
  that work for every team.
- ContractsLibrary's Smart Wallet spec made the composition obvious —
  the delegated withdraw-0 script model is exactly what `mandate_cap`
  plugs into. The one sharp edge: caps as compile-time parameters mean
  a cap change swaps script instances and resets history (documented in
  Limits above); a datum-carried config option would help guard-style
  compositions.

## Repository layout

- `on-chain/` — Aiken validators (`mandate_cap` + library composition).
- `off-chain/` — MeshJS builders, state mirror, CLI, adversary harness.
- `frontend/` — preprod dashboard + spend simulator (dependency-free),
  plus the CIP-30 wallet UI (`wallet.ts`, bundled to `wallet.bundle.js`
  by `just frontend-build`; hosted on GitHub Pages from the `gh-pages`
  branch).
- `spec/` — protocol spec.
