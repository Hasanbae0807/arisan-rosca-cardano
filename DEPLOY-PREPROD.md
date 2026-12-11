# Preprod deployment — honest status & exact steps

Status (12 Dec 2026): **not yet deployed to preprod.** There is no script
address or policy ID to list yet, and none is invented here. The validator
is parameterized by a one-shot seed UTxO, so each group's script address is
derived when the group is created (`getGroupScript(seed)` in
`off-chain/src/contract.ts`); the address to publish is the one printed by
the first real `create-group` run.

## What blocks a live preprod deploy today

1. A Demeter (Blockfrost-compatible) API key — `DEMETER_API_KEY`.
2. A throwaway preprod wallet mnemonic funded with test ADA from the
   Cardano testnet faucet — `MNEMONIC`.

Both go in `off-chain/.env.local` (gitignored), never in the repo.

## Steps once those exist (one command each)

```bash
cp off-chain/.env.example off-chain/.env.local   # fill DEMETER_API_KEY + MNEMONIC
just -f off-chain/Justfile dev                   # blueprint + env check
just -f off-chain/Justfile create-group 10000000 10080 addr_test1... addr_test1...
```

Record from that run, in this file and the README status section:
group script address, seed UTxO (tx hash + index), creation tx hash.
Then `contribute` from each member and `payout` to complete round 0, and
link the preprod explorer pages for each tx.

## Verified locally (12 Dec 2026)

- Off-chain unit tests re-run green: 3 passed; devnet integration test
  self-skips without a Yaci devnet (Yaci not installed on the build VM).
- On-chain: 14 Aiken unit tests green at build time (`aiken check`);
  `blueprint/plutus.json` committed.
- `frontend/index.html` is a dependency-free read-only page (group UTxO
  lookup via public Koios preprod); writes go through the CLI.
