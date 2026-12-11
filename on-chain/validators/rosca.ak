use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Script, VerificationKey, from_verification_key}
use cardano/assets.{from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}

// Arisan ROSCA — rotating savings enforced on-chain. See spec/ROSCA-DESIGN.md.
//
// One script UTxO carries the whole group state in an inline datum. The
// validator is parameterised by a one-shot seed UTxO reference so every
// group is a distinct script instance and state UTxOs cannot be confused
// across groups. Times are POSIX milliseconds (the unit of a transaction
// validity interval), not slots.

/// Group state, carried as the inline datum of the group UTxO.
pub type GroupDatum {
  /// Payment key hashes in rotation order; round r pays members[r].
  members: List<VerificationKeyHash>,
  /// Lovelace each member contributes per round (ADA-only in v1).
  contribution: Int,
  /// Round length in milliseconds.
  round_length: Int,
  /// POSIX time (ms) at which round 0 opens.
  start_time: Int,
  /// Current round, 0 .. N-1.
  current_round: Int,
  /// Per-member flag: contributed for the current round.
  paid: List<Bool>,
  /// Per-member flag: already received the pool.
  received: List<Bool>,
}

/// Actions on the group UTxO.
pub type Action {
  /// Pay member `member_index`'s contribution for the current round. The
  /// signer may be any member, so a group can cover a defaulter and settle
  /// the debt off-chain while the rotation keeps moving.
  Contribute { member_index: Int }
  /// Pay the full pool to this round's recipient. Anyone may trigger it
  /// once every member has contributed.
  Payout
  /// Escape hatch before the first payout: after round 0's deadline, a
  /// contributor reclaims exactly their own contribution.
  Abort { member_index: Int }
}

validator rosca(_seed: OutputReference) {
  spend(
    datum: Option<GroupDatum>,
    redeemer: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    let Transaction { inputs, outputs, extra_signatories, validity_range, .. } =
      tx
    // The group UTxO being spent, and the only script input allowed: a
    // second group UTxO in the same transaction could double-satisfy the
    // continuing-output checks.
    expect Some(own_input) =
      list.find(inputs, fn(input) { input.output_reference == own_ref })
    let own_address = own_input.output.address
    let script_inputs =
      list.filter(inputs, fn(input) { input.output.address == own_address })
    expect list.length(script_inputs) == 1
    let input_lovelace = lovelace_of(own_input.output.value)
    // The pool is ADA-only; no native tokens may ride along.
    expect own_input.output.value == from_lovelace(input_lovelace)
    let continuing =
      list.filter(outputs, fn(output) { output.address == own_address })
    let n = list.length(datum.members)
    let pool = n * datum.contribution
    let round_start = datum.start_time + datum.current_round * datum.round_length
    let round_end = round_start + datum.round_length

    when redeemer is {
      Contribute { member_index } -> {
        expect Some(False) = list.at(datum.paid, member_index)
        expect list.at(datum.members, member_index) != None
        // Signed by a member (self-pay or cover contribution).
        expect list.any(
          extra_signatories,
          fn(signer) { list.has(datum.members, signer) },
        )
        // Validity interval fully inside the current round window.
        expect within(validity_range, round_start, round_end)
        let expected_datum =
          GroupDatum {
            ..datum,
            paid: set_flag(datum.paid, member_index, True),
          }
        expect [continuing_output] = continuing
        continuing_output.datum == InlineDatum(expected_datum) && continuing_output.value == from_lovelace(
          input_lovelace + datum.contribution,
        )
      }
      Payout -> {
        expect list.all(datum.paid, fn(flag) { flag })
        expect Some(recipient) = list.at(datum.members, datum.current_round)
        expect Some(False) = list.at(datum.received, datum.current_round)
        // The pool reaches the recipient (summed over their outputs, so
        // change handling stays flexible off-chain).
        let paid_to_recipient =
          list.foldl(
            outputs,
            0,
            fn(output, total) {
              if output.address.payment_credential == VerificationKey(recipient) {
                total + lovelace_of(output.value)
              } else {
                total
              }
            },
          )
        expect paid_to_recipient >= pool
        if datum.current_round + 1 == n {
          // Final round: the group closes, no continuing output. The
          // remaining min-ADA rides along to the last recipient.
          list.is_empty(continuing)
        } else {
          let expected_datum =
            GroupDatum {
              ..datum,
              current_round: datum.current_round + 1,
              paid: list.map(datum.paid, fn(_) { False }),
              received: set_flag(datum.received, datum.current_round, True),
            }
          expect [continuing_output] = continuing
          continuing_output.datum == InlineDatum(expected_datum) && continuing_output.value == from_lovelace(
            input_lovelace - pool,
          )
        }
      }
      Abort { member_index } -> {
        // Only before the first payout, and only once round 0's deadline
        // has passed without completing.
        expect datum.current_round == 0
        expect list.all(datum.received, fn(flag) { !flag })
        expect Some(True) = list.at(datum.paid, member_index)
        expect Some(member) = list.at(datum.members, member_index)
        expect list.has(extra_signatories, member)
        expect starts_at_or_after(validity_range, round_end)
        let new_paid = set_flag(datum.paid, member_index, False)
        if list.all(new_paid, fn(flag) { !flag }) {
          // Last contributor out: close the group, min-ADA returns with
          // the reclaim instead of being locked forever.
          list.is_empty(continuing)
        } else {
          let expected_datum = GroupDatum { ..datum, paid: new_paid }
          expect [continuing_output] = continuing
          continuing_output.datum == InlineDatum(expected_datum) && continuing_output.value == from_lovelace(
            input_lovelace - datum.contribution,
          )
        }
      }
    }
  }

  else(_) {
    fail
  }
}

fn set_flag(flags: List<Bool>, index: Int, value: Bool) -> List<Bool> {
  list.indexed_map(
    flags,
    fn(i, flag) {
      if i == index {
        value
      } else {
        flag
      }
    },
  )
}

/// The whole validity interval lies in [start, end).
fn within(range: Interval, start: Int, end: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lower) ->
      when range.upper_bound.bound_type is {
        Finite(upper) -> lower >= start && upper <= end
        _ -> False
      }
    _ -> False
  }
}

/// The validity interval starts at or after `point` (deadline passed).
fn starts_at_or_after(range: Interval, point: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lower) -> lower >= point
    _ -> False
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const alice = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const bob = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const carol = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const contribution = 10_000_000

const min_ada = 2_000_000

fn test_datum(paid: List<Bool>, round: Int, received: List<Bool>) -> GroupDatum {
  GroupDatum {
    members: [alice, bob, carol],
    contribution,
    round_length: 1000,
    start_time: 0,
    current_round: round,
    paid,
    received,
  }
}

fn script_address() -> Address {
  Address {
    payment_credential: Script(
      #"11111111111111111111111111111111111111111111111111111111",
    ),
    stake_credential: None,
  }
}

fn group_input(ref: OutputReference, lovelace: Int) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: script_address(),
      value: from_lovelace(lovelace),
      datum: InlineDatum(test_datum([False, False, False], 0, [False, False, False])),
      reference_script: None,
    },
  }
}

fn continuing_output(datum: GroupDatum, lovelace: Int) -> Output {
  Output {
    address: script_address(),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn member_output(member: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: from_verification_key(member),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn window(lower: Int, upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound {
      bound_type: Finite(lower),
      is_inclusive: True,
    },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: True,
    },
  }
}

fn seed_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

test contribute_happy_path() {
  let ref = seed_ref()
  let datum = test_datum([False, False, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada)],
      outputs: [
        continuing_output(
          test_datum([True, False, False], 0, [False, False, False]),
          min_ada + contribution,
        ),
      ],
      extra_signatories: [alice],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Contribute { member_index: 0 }, ref, tx)
}

test contribute_cover_for_defaulter() {
  // Bob pays Carol's share: flag flips for Carol, signer is Bob.
  let ref = seed_ref()
  let datum = test_datum([True, True, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 2 * contribution)],
      outputs: [
        continuing_output(
          test_datum([True, True, True], 0, [False, False, False]),
          min_ada + 3 * contribution,
        ),
      ],
      extra_signatories: [bob],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Contribute { member_index: 2 }, ref, tx)
}

test contribute_double_pay_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, False, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + contribution)],
      outputs: [
        continuing_output(datum, min_ada + 2 * contribution),
      ],
      extra_signatories: [alice],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Contribute { member_index: 0 }, ref, tx)
}

test contribute_outsider_signer_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([False, False, False], 0, [False, False, False])
  let outsider = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada)],
      outputs: [
        continuing_output(
          test_datum([True, False, False], 0, [False, False, False]),
          min_ada + contribution,
        ),
      ],
      extra_signatories: [outsider],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Contribute { member_index: 0 }, ref, tx)
}

test contribute_outside_window_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([False, False, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada)],
      outputs: [
        continuing_output(
          test_datum([True, False, False], 0, [False, False, False]),
          min_ada + contribution,
        ),
      ],
      extra_signatories: [alice],
      validity_range: window(1000, 2000),
    }
  rosca.spend(seed_ref(), Some(datum), Contribute { member_index: 0 }, ref, tx)
}

test payout_happy_path() {
  let ref = seed_ref()
  let datum = test_datum([True, True, True], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 3 * contribution)],
      outputs: [
        member_output(alice, 3 * contribution),
        continuing_output(
          test_datum([False, False, False], 1, [True, False, False]),
          min_ada,
        ),
      ],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Payout, ref, tx)
}

test payout_before_full_funding_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, True, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 2 * contribution)],
      outputs: [
        member_output(alice, 3 * contribution),
        continuing_output(
          test_datum([False, False, False], 1, [True, False, False]),
          min_ada,
        ),
      ],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Payout, ref, tx)
}

test payout_wrong_recipient_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, True, True], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 3 * contribution)],
      outputs: [
        member_output(bob, 3 * contribution),
        continuing_output(
          test_datum([False, False, False], 1, [True, False, False]),
          min_ada,
        ),
      ],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Payout, ref, tx)
}

test payout_short_pool_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, True, True], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 3 * contribution)],
      outputs: [
        member_output(alice, 3 * contribution - 1),
        continuing_output(
          test_datum([False, False, False], 1, [True, False, False]),
          min_ada + 1,
        ),
      ],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Payout, ref, tx)
}

test payout_final_round_closes_group() {
  let ref = seed_ref()
  let datum = test_datum([True, True, True], 2, [True, True, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 3 * contribution)],
      outputs: [member_output(carol, min_ada + 3 * contribution)],
      validity_range: window(2000, 3000),
    }
  rosca.spend(seed_ref(), Some(datum), Payout, ref, tx)
}

test abort_reclaim_after_deadline() {
  let ref = seed_ref()
  let datum = test_datum([True, True, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 2 * contribution)],
      outputs: [
        member_output(alice, contribution),
        continuing_output(
          test_datum([False, True, False], 0, [False, False, False]),
          min_ada + contribution,
        ),
      ],
      extra_signatories: [alice],
      validity_range: window(1000, 2000),
    }
  rosca.spend(seed_ref(), Some(datum), Abort { member_index: 0 }, ref, tx)
}

test abort_last_contributor_closes_group() {
  let ref = seed_ref()
  let datum = test_datum([False, True, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + contribution)],
      outputs: [member_output(bob, min_ada + contribution)],
      extra_signatories: [bob],
      validity_range: window(1000, 2000),
    }
  rosca.spend(seed_ref(), Some(datum), Abort { member_index: 1 }, ref, tx)
}

test abort_before_deadline_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, False, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + contribution)],
      outputs: [member_output(alice, min_ada + contribution)],
      extra_signatories: [alice],
      validity_range: window(0, 1000),
    }
  rosca.spend(seed_ref(), Some(datum), Abort { member_index: 0 }, ref, tx)
}

test abort_someone_elses_contribution_fails() fail {
  let ref = seed_ref()
  let datum = test_datum([True, True, False], 0, [False, False, False])
  let tx =
    Transaction {
      ..placeholder,
      inputs: [group_input(ref, min_ada + 2 * contribution)],
      outputs: [
        member_output(bob, contribution),
        continuing_output(
          test_datum([False, True, False], 0, [False, False, False]),
          min_ada + contribution,
        ),
      ],
      extra_signatories: [bob],
      validity_range: window(1000, 2000),
    }
  rosca.spend(seed_ref(), Some(datum), Abort { member_index: 0 }, ref, tx)
}
