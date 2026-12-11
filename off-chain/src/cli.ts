import { resolvePaymentKeyHash } from "@meshsdk/core";

import {
  getBundledValidator,
  hasBundledBlueprint,
  parseGroupDatum,
  SeedUtxo,
} from "./contract.js";
import { createRoscaContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point. Submits real transactions when the blueprint is
// bundled and the environment is configured; degrades to guidance otherwise.
//
//   npm start                                  # status
//   npx tsx src/cli.ts create-group <contributionLovelace> <roundMinutes> <memberAddress...>
//   npx tsx src/cli.ts contribute <seedTxHash> <seedIndex> <groupTxHash> <memberIndex>
//   npx tsx src/cli.ts payout     <seedTxHash> <seedIndex> <groupTxHash> <recipientAddress>
//   npx tsx src/cli.ts abort      <seedTxHash> <seedIndex> <groupTxHash> <memberIndex> <memberAddress>
//   npx tsx src/cli.ts show       <groupTxHash>

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just build-on-chain");
    return;
  }
  console.log(`Bundled ROSCA validator: ${getBundledValidator().length} hex chars`);
  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready. Commands: create-group | contribute | payout | abort | show");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build-on-chain");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function setup() {
  const env = requireEnv();
  const { contract, wallet, provider } = await createRoscaContractFromEnv({ env });
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000");
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  return { contract, wallet, address };
}

async function groupUtxoOrThrow(
  contract: Awaited<ReturnType<typeof setup>>["contract"],
  groupTxHash: string,
) {
  const utxo = await contract.getGroupUtxo(groupTxHash);
  if (utxo === undefined) {
    throw new Error(`No group UTxO (inline datum) found in tx ${groupTxHash}.`);
  }
  return utxo;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "create-group": {
      const [contribution, roundMinutes, ...members] = args;
      if (!contribution || !roundMinutes || members.length < 2) {
        throw new Error(
          "usage: create-group <contributionLovelace> <roundMinutes> <memberAddress...>",
        );
      }
      const { contract } = await setup();
      const { built, seed, address } = await contract.createGroup({
        memberAddresses: members,
        contribution: BigInt(contribution),
        roundLengthMs: BigInt(roundMinutes) * 60_000n,
        startTimeMs: BigInt(Date.now()),
      });
      await built.sign();
      await built.submit();
      console.log("Arisan group created.");
      console.log(`  tx:      ${built.txHash}`);
      console.log(`  seed:    ${seed.txHash} ${seed.outputIndex}`);
      console.log(`  address: ${address}`);
      break;
    }
    case "contribute": {
      const [seedTxHash, seedIndex, groupTxHash, memberIndex] = args;
      if (!seedTxHash || !seedIndex || !groupTxHash || !memberIndex) {
        throw new Error(
          "usage: contribute <seedTxHash> <seedIndex> <groupTxHash> <memberIndex>",
        );
      }
      const { contract, address } = await setup();
      const seed: SeedUtxo = { txHash: seedTxHash, outputIndex: Number(seedIndex) };
      const built = await contract.contribute({
        groupUtxo: await groupUtxoOrThrow(contract, groupTxHash),
        seed,
        memberIndex: Number(memberIndex),
        signerPkh: resolvePaymentKeyHash(address),
      });
      await built.sign();
      await built.submit();
      console.log(`Contribution submitted. tx: ${built.txHash}`);
      break;
    }
    case "payout": {
      const [seedTxHash, seedIndex, groupTxHash, recipientAddress] = args;
      if (!seedTxHash || !seedIndex || !groupTxHash || !recipientAddress) {
        throw new Error(
          "usage: payout <seedTxHash> <seedIndex> <groupTxHash> <recipientAddress>",
        );
      }
      const { contract } = await setup();
      const built = await contract.payout({
        groupUtxo: await groupUtxoOrThrow(contract, groupTxHash),
        seed: { txHash: seedTxHash, outputIndex: Number(seedIndex) },
        recipientAddress,
      });
      await built.sign();
      await built.submit();
      console.log(`Payout submitted. tx: ${built.txHash}`);
      break;
    }
    case "abort": {
      const [seedTxHash, seedIndex, groupTxHash, memberIndex, memberAddress] = args;
      if (!seedTxHash || !seedIndex || !groupTxHash || !memberIndex || !memberAddress) {
        throw new Error(
          "usage: abort <seedTxHash> <seedIndex> <groupTxHash> <memberIndex> <memberAddress>",
        );
      }
      const { contract } = await setup();
      const built = await contract.abort({
        groupUtxo: await groupUtxoOrThrow(contract, groupTxHash),
        seed: { txHash: seedTxHash, outputIndex: Number(seedIndex) },
        memberIndex: Number(memberIndex),
        memberAddress,
      });
      await built.sign();
      await built.submit();
      console.log(`Abort reclaim submitted. tx: ${built.txHash}`);
      break;
    }
    case "show": {
      const [groupTxHash] = args;
      if (!groupTxHash) throw new Error("usage: show <groupTxHash>");
      const { contract } = await setup();
      const datum = parseGroupDatum(await groupUtxoOrThrow(contract, groupTxHash));
      console.log(JSON.stringify(datum, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
      break;
    }
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | create-group | contribute | payout | abort | show`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
