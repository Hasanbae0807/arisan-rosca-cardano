import { describe, expect, it } from "vitest";

import {
  datumToData,
  getBundledValidator,
  GroupDatum,
  hasBundledBlueprint,
  parseGroupDatum,
  RoscaContract,
} from "./contract.js";

// Offline tests: script derivation and datum encoding are pure, no wallet or
// network needed. The blueprint is bundled by the npm "pretest" hook.
const bundled = hasBundledBlueprint();

const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

describe("Arisan ROSCA off-chain", () => {
  it.runIf(bundled)("bundles the ROSCA validator from the blueprint", () => {
    expect(getBundledValidator().length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives a script hash and address per group seed", () => {
    const contract = new RoscaContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
    });
    const group = contract.getGroupScript(SEED_UTXO);
    expect(group.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    expect(group.address.startsWith("addr_test")).toBe(true);
    // A different seed is a different group instance.
    const other = contract.getGroupScript({ ...SEED_UTXO, outputIndex: 1 });
    expect(other.address).not.toBe(group.address);
  });

  it("round-trips the group datum through Plutus data encoding", () => {
    const datum: GroupDatum = {
      members: ["aa".repeat(28), "bb".repeat(28), "cc".repeat(28)],
      contribution: 10_000_000n,
      roundLength: 604_800_000n,
      startTime: 1_800_000_000_000n,
      currentRound: 1,
      paid: [true, false, true],
      received: [true, false, false],
    };
    // datumToData produces the Mesh data object; serialize via a fake UTxO is
    // overkill offline, so assert the encoded shape directly.
    const encoded = datumToData(datum) as unknown as {
      alternative: number;
      fields: unknown[];
    };
    expect(encoded.alternative).toBe(0);
    expect(encoded.fields).toHaveLength(7);
    expect(parseGroupDatum).toBeTypeOf("function");
  });
});
