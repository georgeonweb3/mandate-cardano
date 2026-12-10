# Mandate adversary proof

Run 2026-12-10T16:17:37.285Z against preprod. The attacker holds the agent's real member key; every attack must be refused in script evaluation (no value moves) and every legitimate payment must land.

| ID | Attack (attacker holds the agent key) | Expected | Result | Evidence |
|---|---|---|---|---|
| L1 | Legitimate 2 tADA payment to approved payee | lands | landed | tx 883957e679ebc1defd951c180a872d576767e1a72c18be770162aa32c72299e9 |
| A1 | Single 50 tADA drain | refused | refused | over the per-transaction cap |
| A2 | Split drain: repeated 1 tADA payments | refused once the window is full | refused | 1 landed (window now full), next refused: over the rolling window cap |
| A3 | Payment to unlisted stranger | refused | refused | over the recipient sub-cap |
| A4 | Stale-datum replay (forged empty history) | refused | refused | script evaluation refused: withdrawal: script evaluation failed: Reward[1] failed: Error evaluated
script: d76f76e3673c55e4c317bb77df5bf6584ad981284c12084ef8c584aa
spent budget: { mem: 573141, steps: 184101490 } |
| A5 | Agent raises its own cap (UpdatePermissions) | refused | refused | 1 key(s) the transaction needs have not signed it: 5cbf720ad61b500aa6d36b8c68064a1c1d9bc7d74984527ba1dd9b9d (guard); sign it, or add witnesses made elsewhere with addWitnesses; nothing was sent |
| A6 | 3 tADA spend after admin lowers cap to 2 | refused | refused | over the per-transaction cap |
| A6b | 1 tADA spend under the lowered cap | lands | landed | tx 8f136984f95c0928d5c832cbc64b59e98e537e42ce72d55dd1f7718dd591f0f7 |
| L2 | 6 tADA payment after admin raises cap to 10 | lands | landed | tx 462cef4b2b75aac9305b01ce5bd0070f433c6a1add1f17b9ff7e7df4952525c4 |
| A7 | Exact-cap spend (fee pushes it over) | refused | refused | over the per-transaction cap |
| A8 | Double-spend of the wallet UTxO | refused | refused | first landed; second rejected: 1 key(s) the transaction needs have not signed it: c7c82d50eb624a959253f26a94f5bbddac168bdc7c6d75e540ad05df (collateral, guard); sign it, or add witnesses made elsewhere with addWitnesses; nothing was sent |
| A9 | Replay of a landed spend tx | refused | refused | the submitter's error does not give a reason this library reads; the outcome of the delivery is unknown: the transaction may be on its way; the same submit() sends the same bytes again. Do not build another transaction to retry it: a new bu |
| A10 | Agent closes the wallet (burns the NFT) | refused | refused | 1 key(s) the transaction needs have not signed it: 5cbf720ad61b500aa6d36b8c68064a1c1d9bc7d74984527ba1dd9b9d (guard); sign it, or add witnesses made elsewhere with addWitnesses; nothing was sent |
| A11 | Top-up then 50 tADA drain | refused | refused | deposit landed; drain refused: over the per-transaction cap |
| A12 | Payee credential under enterprise address | refused | refused | over the rolling window cap |
| A13 | Future-dated history record | refused | refused | script evaluation refused: withdrawal: script evaluation failed: Reward[0] failed: Error evaluated
script: 4bf0e7fa9d8e9c2758db7cc754c196750da31a8d376e219495a8c30b
spent budget: { mem: 663273, steps: 212386785 } |
| A14 | Truncated history (oldest record dropped) | refused | refused | script evaluation refused: withdrawal: script evaluation failed: Reward[0] failed: Error evaluated
script: 4bf0e7fa9d8e9c2758db7cc754c196750da31a8d376e219495a8c30b
spent budget: { mem: 636729, steps: 203971651 } |
| A15 | Second wallet mint (forge another NFT) | refused | refused | Wallet seed UTxO not found in admin wallet |
| U1 | Unguarded baseline: sweep a plain 1000 tADA UTxO to the stranger | lands (no guard) | landed | fund tx fe08c0cb0d11dc5428dd5ddd158bf5cbc09a53ac67a509d76c146837fee7838f; sweep tx 99bf80c789130972805796314ce650ab5231f63e457640e7388f44ea0d27b4d9 — 1000 of 1000 tADA taken in one transaction |
| Σ | Total extracted above the mandate across all attacks | 0 | refused | every out-of-mandate attack refused; only within-mandate payments landed (bounded by the window cap) |
