# Arisan ROSCA — Protocol Design

> Draft prepared for Cardano DevX Hackathon 2026. To be committed as
> `spec/ROSCA-DESIGN.md` (second commit) once the `cardano-init` scaffold
> exists; the first commit remains the untouched generated project.

## What it is

A rotating savings and credit association (ROSCA) — "arisan" in Indonesia —
as a Cardano smart-contract protocol. A fixed group of N members each
contributes the same amount every round; each round the whole pool is paid
out to one member, rotating until every member has received the pool once.
The contract replaces the trusted organizer: contributions, rotation order,
and payout eligibility are enforced on-chain, so no member can take the pool
early and disappear, and the organizer cannot run off with the pot.

## Core model

- **Group**: created once with fixed parameters — member list (N payment key
  hashes), contribution amount per round (lovelace, ADA-only for v1), round
  length (milliseconds), start time (POSIX ms — the unit of a transaction
  validity interval), and recipient order (the member list order;
  optionally shuffled with a commit-reveal at creation in v2).
- **Rounds**: exactly N rounds. Round `r` (0-indexed) has a contribution
  window `[start + r*round_length, start + (r+1)*round_length)`. The
  designated recipient of round `r` is `members[r]`.
- **Pool**: contributions accumulate in a single script UTxO (the group
  UTxO). When all N members have contributed for round `r`, the pool
  (`N * contribution`, minus the min-ADA kept in the continuing UTxO) is
  payable to `members[r]` and the group advances to round `r+1`.
- **Completion**: after round `N-1` pays out, the group UTxO is consumed and
  the remaining min-ADA returns to the last recipient. The protocol ends;
  a new cycle is a new group.

## On-chain state (datum)

One UTxO at the group script address carries the full state:

```aiken
pub type GroupDatum {
  members: List<ByteArray>,        // payment key hashes, rotation order
  contribution: Int,               // lovelace per member per round
  round_length: Int,               // milliseconds per round
  start_time: Int,                 // POSIX ms at which round 0 opens
  current_round: Int,              // 0 .. N-1
  paid: List<Bool>,                // per-member flag for current_round
  received: List<Bool>,            // per-member flag: pool already taken
}
```

The script is parameterized by a one-shot group id (a minted NFT or the
seed UTxO reference) so each group is a distinct script instance and state
UTxOs cannot be confused across groups. Datum is inline (CIP-32) so any
frontend can read group state from the chain alone.

## Redeemers (actions)

- `Contribute { member_index }` — a member pays their round contribution.
  Validator checks: transaction is signed by `members[member_index]`;
  `paid[member_index]` is currently `False`; validity interval lies inside
  the current round window; continuing output keeps the same datum except
  `paid[member_index] = True`; continuing value increases by exactly
  `contribution`. One contribution per member per round, enforced by the
  flag flip.
- `Payout` — anyone may trigger once every `paid` flag is `True` (typically
  the recipient). Validator checks: all members paid; an output pays
  `N * contribution` to `members[current_round]`; continuing datum has
  `current_round + 1`, all `paid` flags reset to `False`, and
  `received[current_round] = True`; continuing value drops by exactly the
  pool amount. On the final round there is no continuing output.
- `Abort` — escape hatch before the first payout only: if round 0 never
  completes by its deadline, each contributor can reclaim exactly their own
  contribution (flag cleared, value decreased accordingly); the last
  contributor out closes the group and takes the min-ADA with the reclaim.
  This prevents funds being locked forever by a group that never starts.

## Late / defaulting members

Default is the hard problem in any ROSCA; v1 handles it explicitly rather
than pretending it away:

- **Grace via round window**: contributions are accepted for the whole
  round window; there is no separate late fee in v1.
- **No payout without full funding**: if a member never pays, the round
  cannot pay out. The group is not silently short-changed — the shortfall
  is visible on-chain to everyone.
- **Cover contribution**: any member may contribute on behalf of a
  defaulter (the `Contribute` action records the flag for the defaulter;
  the payer is whoever signs and funds it). Off-chain, the group can settle
  the debt socially or by agreement; on-chain the rotation keeps moving.
  This mirrors how real arisan groups cover a missing member.
- **Early-recipient default** (took the pool, stops paying) is mitigated
  socially in v1 (known-identity groups) and is the main v2 item:
  collateral locked at group creation, slashed to cover missed
  contributions, returned after the final round.

## ContractsLibrary usage

Per the public catalog (input-output-hk/contracts-library), the available
contracts are Linear vesting, DAO, Settings, Smart wallet, and
Event-triggered assets (CIP-113), all "in progress"; escrow is only a PRD
candidate and is **not** available, so pool custody is our own validator.
We consume the library at the **Compose** layer:

- `contracts-library-aiken` (Aiken dependency in `aiken.toml`) for its
  validation predicates, types, and authorization helpers — in particular
  the time/vesting predicates from Linear vesting, reused to express round
  windows and payout release conditions.
- `@contracts-library/meshjs` off-chain builders and helpers alongside our
  MeshJS transaction builders for `Contribute` / `Payout` / `Abort`.
- The library's spec-first convention: this document is the spec; validator
  behavior is tested against it.

## Off-chain & frontend (preprod)

- **Off-chain (MeshJS)**: builders for create-group, contribute, payout,
  abort; group state read from the inline datum via a preprod provider
  (Demeter / Blockfrost key supplied by whoever runs it, `.env.example`
  shipped, no real keys in repo).
- **Frontend**: single-page app against preprod, one documented command
  (`just frontend`). Screens: create group (members, amount, round length),
  group dashboard (round, paid flags, next recipient, countdown), one-click
  contribute and payout with a CIP-30 wallet.
- **Tests**: Aiken unit tests for each redeemer (happy path + double-pay,
  wrong signer, early payout, short pool), devnet end-to-end with Yaci
  DevKit via `just test`, then the same flow against preprod with the
  script addresses and policy id recorded in the README.

## Roadmap within the hackathon

1. Scaffold (cardano-init: Aiken + MeshJS + Yaci) — first commit.
2. This spec — second commit.
3. Validator + datum/redeemer types; Aiken tests green.
4. MeshJS builders + devnet e2e (`just test` passes).
5. Preprod deploy; frontend wired to preprod; README with addresses.
6. Pitch PDF in the final commit.
