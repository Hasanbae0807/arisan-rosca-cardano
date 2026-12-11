import { MeshWallet, resolvePaymentKeyHash, UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { parseGroupDatum, RoscaContract, SeedUtxo } from "./contract.js";
import {
  createProvider,
  loadEnv,
  resolveNetwork,
  topupOnDevnet,
} from "./node.js";

// Devnet end-to-end: a full 3-member arisan cycle (create → 3 rounds of
// contribute ×3 + payout → group closes) against a local Yaci DevKit devnet.
// Self-skips when no devnet is configured (INDEXER_URL absent), so `just test`
// stays green without one; `just test-integration` provides the devnet.
const env = loadEnv();
const onDevnet = env.ok && env.env.provider.kind === "yaci";

async function waitForUtxo(
  contract: RoscaContract,
  txHash: string,
): Promise<UTxO> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const utxo = await contract.getGroupUtxo(txHash).catch(() => undefined);
    if (utxo) return utxo;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Group UTxO from tx ${txHash} never appeared`);
}

describe("Arisan ROSCA devnet e2e", () => {
  it.runIf(onDevnet)(
    "runs a full 3-member rotation and closes the group",
    async () => {
      if (!env.ok) throw new Error("env not ok");
      const provider = createProvider(env.env.provider);
      const network = await resolveNetwork(env.env, provider);

      const members = await Promise.all(
        [0, 1, 2].map(async () => {
          const wallet = new MeshWallet({
            networkId: 0,
            fetcher: provider,
            submitter: provider,
            key: { type: "mnemonic", words: MeshWallet.generateMnemonic() },
          });
          await wallet.init();
          const address = await wallet.getChangeAddress();
          await topupOnDevnet(provider, address, "1000");
          return {
            wallet,
            address,
            contract: new RoscaContract({ provider, network, wallet }),
          };
        }),
      );

      const contribution = 5_000_000n;
      const roundLengthMs = 45_000n;
      const startTimeMs = BigInt(Date.now() - 1000);
      const { built, seed } = await members[0]!.contract.createGroup({
        memberAddresses: members.map((m) => m.address),
        contribution,
        roundLengthMs,
        startTimeMs,
      });
      await built.sign();
      await built.submit();
      let groupTxHash = built.txHash;
      const groupSeed: SeedUtxo = seed;

      for (let round = 0; round < 3; round++) {
        // Contributions are only valid inside the round window; wait for it.
        const roundStart = Number(startTimeMs + BigInt(round) * roundLengthMs);
        const waitMs = roundStart + 1000 - Date.now();
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        for (let memberIndex = 0; memberIndex < 3; memberIndex++) {
          const member = members[memberIndex]!;
          const groupUtxo = await waitForUtxo(member.contract, groupTxHash);
          const tx = await member.contract.contribute({
            groupUtxo,
            seed: groupSeed,
            memberIndex,
            signerPkh: resolvePaymentKeyHash(member.address),
          });
          await tx.sign();
          await tx.submit();
          groupTxHash = tx.txHash;
        }
        const recipient = members[round]!;
        const groupUtxo = await waitForUtxo(recipient.contract, groupTxHash);
        const datum = parseGroupDatum(groupUtxo);
        expect(datum.currentRound).toBe(round);
        expect(datum.paid).toEqual([true, true, true]);
        const tx = await recipient.contract.payout({
          groupUtxo,
          seed: groupSeed,
          recipientAddress: recipient.address,
        });
        await tx.sign();
        await tx.submit();
        groupTxHash = tx.txHash;
        if (round < 2) {
          const next = await waitForUtxo(recipient.contract, groupTxHash);
          expect(parseGroupDatum(next).currentRound).toBe(round + 1);
        }
      }
      // Final payout closed the group: no group UTxO remains.
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const remaining = await members[0]!.contract
        .getGroupUtxo(groupTxHash)
        .catch(() => undefined);
      expect(remaining).toBeUndefined();
    },
    600_000,
  );
});
