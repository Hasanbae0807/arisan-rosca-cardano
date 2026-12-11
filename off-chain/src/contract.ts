import {
  applyParamsToScript,
  BuiltinByteString,
  BuiltTx,
  ConStr,
  deserializeDatum,
  guard,
  IFetcher,
  ISubmitter,
  Integer,
  List,
  mBool,
  mConStr0,
  mConStr1,
  mConStr2,
  NetworkInput,
  output,
  outputReference,
  resolvePaymentKeyHash,
  resolveScriptHash,
  spend,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Arisan ROSCA contract (see
// spec/ROSCA-DESIGN.md). No Node-only dependencies, so a browser frontend can
// import this too. The blueprint is bundled at build time from
// ../blueprint/plutus.json (scripts/bundle-blueprint.mjs).

export const LANGUAGE_VERSION = "V3" as const;

/** Lovelace kept in the group UTxO alongside the pool (covers min-ADA). */
export const GROUP_MIN_ADA = 2_000_000n;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** A reference to the seed UTxO that parameterises one ROSCA group. */
export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

/** Group state, mirroring the on-chain `GroupDatum`. Times are POSIX ms. */
export type GroupDatum = {
  /** Payment key hashes (hex) in rotation order; round r pays members[r]. */
  members: string[];
  /** Lovelace each member contributes per round. */
  contribution: bigint;
  /** Round length in milliseconds. */
  roundLength: bigint;
  /** POSIX time (ms) at which round 0 opens. */
  startTime: bigint;
  currentRound: number;
  paid: boolean[];
  received: boolean[];
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The compiled ROSCA spend validator bundled at build time. */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "rosca.spend");
}

export type RoscaProvider = IFetcher & ISubmitter;

export type RoscaContractInput = {
  provider: RoscaProvider;
  network: NetworkInput;
  wallet: TxWallet;
};

/** Encode a GroupDatum as Plutus data for an inline datum. */
export function datumToData(datum: GroupDatum) {
  return mConStr0([
    datum.members,
    datum.contribution,
    datum.roundLength,
    datum.startTime,
    BigInt(datum.currentRound),
    datum.paid.map((flag) => mBool(flag)),
    datum.received.map((flag) => mBool(flag)),
  ]);
}

/** Decode the inline datum of a group UTxO. */
export function parseGroupDatum(utxo: UTxO): GroupDatum {
  if (!utxo.output.plutusData) throw new Error("UTxO has no inline datum");
  const fields = deserializeDatum<ConStr>(utxo.output.plutusData).fields;
  const members = (fields[0] as List).list.map(
    (item) => (item as BuiltinByteString).bytes,
  );
  const flags = (index: number) =>
    (fields[index] as List).list.map(
      (item) => (item as ConStr).constructor === 1,
    );
  return {
    members,
    contribution: BigInt((fields[1] as Integer).int),
    roundLength: BigInt((fields[2] as Integer).int),
    startTime: BigInt((fields[3] as Integer).int),
    currentRound: Number((fields[4] as Integer).int),
    paid: flags(5),
    received: flags(6),
  };
}

export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

export class RoscaContract {
  private readonly provider: RoscaProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly compiledCode: string;

  constructor(input: RoscaContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
    this.compiledCode = getBundledValidator();
  }

  /** Parameterised script + address for the group seeded by `seed`. Pure. */
  getGroupScript(seed: SeedUtxo): {
    script: string;
    scriptHash: string;
    address: string;
  } {
    const script = applyParamsToScript(
      this.compiledCode,
      [outputReference(seed.txHash, seed.outputIndex)],
      "JSON",
    );
    return {
      script,
      scriptHash: resolveScriptHash(script, LANGUAGE_VERSION),
      address: this.builder.scriptAddress({
        code: script,
        version: LANGUAGE_VERSION,
      }),
    };
  }

  /**
   * Create a group: lock GROUP_MIN_ADA at the group script address with the
   * initial datum. Members are given as addresses (payment key hashes are
   * derived); rotation order is the list order. Returns the built tx and the
   * seed that identifies the group for every later action.
   */
  createGroup = async (params: {
    memberAddresses: string[];
    contribution: bigint;
    roundLengthMs: bigint;
    startTimeMs: bigint;
  }): Promise<{ built: BuiltTx; seed: SeedUtxo; address: string }> => {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const { address } = this.getGroupScript(seed);
    const datum: GroupDatum = {
      members: params.memberAddresses.map((a) => resolvePaymentKeyHash(a)),
      contribution: params.contribution,
      roundLength: params.roundLengthMs,
      startTime: params.startTimeMs,
      currentRound: 0,
      paid: params.memberAddresses.map(() => false),
      received: params.memberAddresses.map(() => false),
    };
    const built = await this.builder.build(
      [
        // Spend the seed so this group script instance is one-shot.
        spend.pubKey({ utxo: seed, label: "seed" }),
        output({
          address,
          value: { lovelace: GROUP_MIN_ADA },
          datum: { type: "inline", data: datumToData(datum) },
          label: "group",
        }),
      ],
      { payer: this.wallet },
    );
    return {
      built,
      seed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
      address,
    };
  };

  /**
   * Contribute member `memberIndex`'s share for the current round. The
   * signing wallet must belong to a member (self-pay or cover contribution);
   * `signerPkh` is that member's payment key hash.
   */
  contribute = async (params: {
    groupUtxo: UTxO;
    seed: SeedUtxo;
    memberIndex: number;
    signerPkh: string;
  }): Promise<BuiltTx> => {
    const datum = parseGroupDatum(params.groupUtxo);
    const { script, address } = this.getGroupScript(params.seed);
    const roundStart =
      datum.startTime + BigInt(datum.currentRound) * datum.roundLength;
    const roundEnd = roundStart + datum.roundLength;
    const nextDatum: GroupDatum = {
      ...datum,
      paid: datum.paid.map((flag, i) =>
        i === params.memberIndex ? true : flag,
      ),
    };
    return this.builder.build(
      [
        spend.plutus({
          utxo: params.groupUtxo,
          script: { code: script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([BigInt(params.memberIndex)]) },
          label: "group",
        }),
        output({
          address,
          value: { lovelace: lovelaceOf(params.groupUtxo) + datum.contribution },
          datum: { type: "inline", data: datumToData(nextDatum) },
          label: "group",
        }),
        guard.pubKey({ keyHash: params.signerPkh }),
        validity({ from: Number(roundStart), until: Number(roundEnd) }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Pay the pool to this round's recipient. Anyone may trigger it once every
   * member has contributed. `recipientAddress` must belong to the recipient.
   */
  payout = async (params: {
    groupUtxo: UTxO;
    seed: SeedUtxo;
    recipientAddress: string;
  }): Promise<BuiltTx> => {
    const datum = parseGroupDatum(params.groupUtxo);
    const recipient = datum.members[datum.currentRound];
    if (resolvePaymentKeyHash(params.recipientAddress) !== recipient) {
      throw new Error("recipientAddress does not belong to this round's recipient");
    }
    const { script, address } = this.getGroupScript(params.seed);
    const pool = BigInt(datum.members.length) * datum.contribution;
    const inputLovelace = lovelaceOf(params.groupUtxo);
    const isFinalRound = datum.currentRound + 1 === datum.members.length;
    const parts = [
      spend.plutus({
        utxo: params.groupUtxo,
        script: { code: script, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) },
        label: "group",
      }),
      output({
        address: params.recipientAddress,
        // Final round: the min-ADA rides along and the group closes.
        value: { lovelace: isFinalRound ? inputLovelace : pool },
        label: "payout",
      }),
    ];
    if (!isFinalRound) {
      const nextDatum: GroupDatum = {
        ...datum,
        currentRound: datum.currentRound + 1,
        paid: datum.paid.map(() => false),
        received: datum.received.map((flag, i) =>
          i === datum.currentRound ? true : flag,
        ),
      };
      parts.push(
        output({
          address,
          value: { lovelace: inputLovelace - pool },
          datum: { type: "inline", data: datumToData(nextDatum) },
          label: "group",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  };

  /**
   * Abort reclaim: after round 0's deadline, member `memberIndex` takes
   * their contribution back. The last contributor out closes the group.
   */
  abort = async (params: {
    groupUtxo: UTxO;
    seed: SeedUtxo;
    memberIndex: number;
    memberAddress: string;
  }): Promise<BuiltTx> => {
    const datum = parseGroupDatum(params.groupUtxo);
    const member = datum.members[params.memberIndex];
    if (resolvePaymentKeyHash(params.memberAddress) !== member) {
      throw new Error("memberAddress does not belong to memberIndex");
    }
    const { script, address } = this.getGroupScript(params.seed);
    const roundEnd = datum.startTime + datum.roundLength;
    const inputLovelace = lovelaceOf(params.groupUtxo);
    const nextPaid = datum.paid.map((flag, i) =>
      i === params.memberIndex ? false : flag,
    );
    const closesGroup = nextPaid.every((flag) => !flag);
    const parts = [
      spend.plutus({
        utxo: params.groupUtxo,
        script: { code: script, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr2([BigInt(params.memberIndex)]) },
        label: "group",
      }),
      output({
        address: params.memberAddress,
        value: {
          lovelace: closesGroup ? inputLovelace : datum.contribution,
        },
        label: "reclaim",
      }),
      guard.pubKey({ keyHash: member! }),
      validity({
        from: Number(roundEnd),
        until: Date.now() + 6 * 60 * 60 * 1000,
      }),
    ];
    if (!closesGroup) {
      parts.push(
        output({
          address,
          value: { lovelace: inputLovelace - datum.contribution },
          datum: {
            type: "inline",
            data: datumToData({ ...datum, paid: nextPaid }),
          },
          label: "group",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  };

  /** The group UTxO produced by a transaction (output with inline datum). */
  getGroupUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };
}
