# arisan-rosca — Arisan ROSCA on Cardano

A rotating savings and credit association (ROSCA) — "arisan" in Indonesia —
as a Cardano smart-contract protocol, built for the Cardano DevX Hackathon.
A fixed group of N members each contributes the same amount every round;
each round the whole pool is paid out to one member, rotating until every
member has received the pool once. The contract replaces the trusted
organizer: contributions, rotation order, and payout eligibility are
enforced on-chain. Full design: [`spec/ROSCA-DESIGN.md`](spec/ROSCA-DESIGN.md).

## How it works

- One script UTxO per group holds the pool and an inline datum: member
  payment key hashes, contribution per round (lovelace), round length,
  start time, current round, and `paid` / `received` flags.
- Redeemers: `Contribute { member_index }` (a member pays their round
  contribution; anyone may cover a defaulter), `Payout` (anyone triggers
  once every member has paid; pool goes to `members[current_round]`),
  `Abort` (escape hatch before the first payout if round 0 never fills).
- The validator is parameterized by a one-shot seed UTxO, so each group
  gets its own script address. Custody is our own Aiken validator — the
  Cardano Contracts Library has no escrow contract yet, so we borrow its
  vesting/time-predicate patterns instead (see spec).

## Run it (one command)

Prerequisites: [`just`](https://just.systems), [Aiken](https://aiken-lang.org),
Node.js ≥ 20.

```bash
just build   # Aiken validator -> blueprint/plutus.json, then MeshJS library
just test    # on-chain tests (aiken check) + off-chain unit tests + devnet e2e
```

To talk to **preprod** (the default in [`.env`](.env):
`CARDANO_NETWORK=preprod`), copy the env template and fill in a Demeter
provider key and a throwaway test-wallet mnemonic:

```bash
cp off-chain/.env.example off-chain/.env.local   # DEMETER_API_KEY + MNEMONIC
just -f off-chain/Justfile dev                   # status: blueprint + env check
just -f off-chain/Justfile create-group 10000000 10080 addr_test1... addr_test1...
```

CLI commands (`off-chain/src/cli.ts`): `create-group`, `contribute`,
`payout`, `abort`, `show`. With a local Yaci devnet running
(`just -f devnet/Justfile dev`), the same commands target the devnet
instead — connection details flow through the root `.env` automatically.

## Status

- ✅ On-chain validator + 14 Aiken unit tests green (`aiken check`).
- ✅ Off-chain MeshJS bindings + CLI; 3 unit tests green, builds clean.
- ⏳ Devnet e2e (Yaci) written but not yet run end-to-end; it self-skips
  when no devnet is configured. Off-chain tests re-verified green
  12 Dec 2026 (3 passed, integration skipped without devnet).
- ⏳ Not yet deployed to preprod — no script address / policy ID to list
  yet. The script address is derived per group from its seed UTxO once a
  group is created. Exact deploy steps + blockers: `DEPLOY-PREPROD.md`.
- ✅ `frontend/index.html`: dependency-free read-only group-state page
  (Koios preprod lookup); writes go through the CLI.

## Architecture

```
arisan-rosca/
├── Justfile                    # Task orchestration (build / test / clean)
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken validator + unit tests
├── off-chain/                  # MeshJS bindings + CLI (TypeScript)
├── devnet/                     # Yaci DevKit local devnet + integration test
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json, built)
├── spec/                       # Protocol specification (ROSCA-DESIGN.md)
├── frontend/                   # Static read-only group-state page
├── DEPLOY-PREPROD.md           # Preprod deploy steps + honest status
└── README.md
```

Generated with [cardano-init](https://github.com/input-output-hk/cardano-init)
(aiken + meshjs + yaci); the first commit is the untouched generated
project. Components compose through `blueprint/plutus.json` and the root
`.env` seam — see `AGENTS.md`.
