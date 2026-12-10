import { MeshWallet } from "@meshsdk/core";

import { hasBundledBlueprint } from "./contract.js";
import {
  type CaudalDeployment,
  caudalParamsFor,
  DEFAULT_MAX_FEE_BPS,
  DEFAULT_MIN_DEPOSIT,
} from "./deployment.js";
import {
  type CaudalEnv,
  createCaudalFromEnv,
  createWalletFromEnv,
  deploymentName,
  deploymentPath,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { chainTime, DEFAULT_FEE_BPS, launchSettings } from "./settings.js";
import { accrued, assetUnit, CaudalContract, type Stream } from "./stream.js";

// Caudal CLI (`just -f off-chain/Justfile <recipe>` or `npx tsx src/cli.ts`).
//
//   status                                   blueprint, env, deployment, settings
//   new-wallet                               print a fresh throwaway mnemonic
//   address                                  this wallet's address (+ devnet top-up)
//   settings-init [applyDelayMs] [feeBps]    launch Settings + save the deployment
//   pause | unpause | set-fee <bps>          governance (propose + apply)
//   stream create <recipient> <ada> <minutes> [startInMinutes]
//   stream list
//   stream claim <id>                        as the recipient (this wallet)
//   stream cancel <id>                       as the sender (this wallet)

const ADA = 1_000_000n;

function fmtAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  return `${sign}${abs / ADA}.${(abs % ADA).toString().padStart(6, "0")}`;
}

function parseAda(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new Error(`not an ADA amount: ${text}`);
  return BigInt(m[1]!) * ADA + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function requireEnv(): CaudalEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

function requireDeployment(env: CaudalEnv): CaudalDeployment {
  const name = deploymentName(env);
  const deployment = loadDeployment(name);
  if (deployment === null) {
    throw new Error(
      `No deployment for "${name}" (${deploymentPath(name)}). Run: just -f off-chain/Justfile settings-init`,
    );
  }
  return deployment;
}

async function connect() {
  const env = requireEnv();
  const deployment = requireDeployment(env);
  return { env, deployment, ...(await createCaudalFromEnv({ env, deployment })) };
}

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first: just build");
    return;
  }
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const name = deploymentName(env.env);
  const deployment = loadDeployment(name);
  if (deployment === null) {
    console.log(`Environment ready (${name}). No deployment yet: run settings-init.`);
    return;
  }
  const { caudal, settings, wallet } = await createCaudalFromEnv({ env: env.env, deployment });
  console.log(`Network:         ${name}`);
  console.log(`Wallet:          ${await wallet.getChangeAddress()}`);
  console.log(`Stream address:  ${caudal.scriptAddress}`);
  console.log(`Stream policy:   ${caudal.policyId}`);
  console.log(`Settings policy: ${caudal.params.settings.policyId}`);
  console.log(`Treasury:        ${caudal.params.treasury}`);
  try {
    const state = await settings.read();
    console.log(
      `Settings:        paused=${state.paused} fee=${state.feeBps} bps (cap ${deployment.maxFeeBps})`,
    );
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(
        `  pending:       paused=${state.pending.paused} fee=${state.pending.feeBps} bps (apply after ${at})`,
      );
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

async function settingsInit(applyDelay: number, feeBps: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 24)}… from the devnet faucet.`);
    await waitForFunds(wallet);
  }
  const network = await resolveNetwork(env, provider);
  const { built, deployment: settingsDeployment } = await launchSettings({
    provider,
    wallet,
    network,
    applyDelay,
    config: { paused: false, feeBps },
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);

  const deployment: CaudalDeployment = {
    network: deploymentName(env),
    settings: settingsDeployment,
    treasury: (process.env.TREASURY_ADDRESS ?? "").trim() || address,
    maxFeeBps: DEFAULT_MAX_FEE_BPS,
    minDeposit: DEFAULT_MIN_DEPOSIT.toString(),
  };
  const caudal = new CaudalContract({
    provider,
    network,
    wallet,
    params: caudalParamsFor(deployment, env.networkId),
  });
  deployment.derived = {
    settingsPolicyId: caudal.params.settings.policyId,
    settingsAddress: caudal.params.settings.address,
    streamPolicyId: caudal.policyId,
    streamAddress: caudal.scriptAddress,
  };
  const path = saveDeployment(deployment);
  console.log(`Settings launched (paused=false, fee=${feeBps} bps). tx: ${built.txHash}`);
  console.log(`Deployment saved to ${path}`);
  console.log(`Stream address: ${caudal.scriptAddress}`);
}

async function setConfig(change: { paused?: boolean; feeBps?: number }): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const target = {
    paused: change.paused ?? state.paused,
    feeBps: change.feeBps ?? state.feeBps,
  };
  if (state.paused === target.paused && state.feeBps === target.feeBps && !state.pending) {
    console.log(`Already paused=${target.paused} fee=${target.feeBps}; nothing to do.`);
    return;
  }
  let applyAfter: number;
  if (
    state.pending &&
    state.pending.paused === target.paused &&
    state.pending.feeBps === target.feeBps
  ) {
    applyAfter = state.pending.applyAfter;
    console.log("That change is already proposed; applying it.");
  } else {
    const proposal = await settings.proposeConfig(target);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed paused=${target.paused} fee=${target.feeBps}. tx: ${proposal.built.txHash}`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }
  if (applyAfter - Date.now() > 10 * 60_000) {
    // A real time-lock: the change is announced; run the same command again
    // after applyAfter to apply it.
    console.log(
      `Announced. It can be applied from ${new Date(applyAfter).toISOString()}: run this command again then.`,
    );
    return;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log(`Applied: paused=${target.paused} fee=${target.feeBps}. tx: ${apply.txHash}`);
}

async function waitForFunds(wallet: MeshWallet): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if ((await wallet.getUtxos()).length > 0) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the wallet was not funded in time");
}

function printStream(s: Stream, now: number): void {
  const d = s.datum;
  const unit = assetUnit(d);
  const acc = accrued(d.total, d.start, d.end, now);
  const amount = (x: bigint) => (unit === "lovelace" ? `${fmtAda(x)} ADA` : `${x} ${unit}`);
  console.log(`• ${s.id}`);
  console.log(`    ${d.sender}  →  ${d.recipient}`);
  console.log(
    `    total ${amount(d.total)}  ${new Date(d.start).toISOString()} → ${new Date(d.end).toISOString()}`,
  );
  console.log(
    `    accrued ${amount(acc)}  withdrawn ${amount(d.withdrawn)}  claimable ${amount(acc - d.withdrawn)}`,
  );
}

async function streamCommand(sub: string | undefined, args: string[]): Promise<void> {
  const { caudal, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const findStream = async (id: string | undefined) => {
    if (!id) throw new Error("usage: stream claim|cancel <id>");
    const s = (await caudal.listStreams()).find((x) => x.id.startsWith(id));
    if (!s) throw new Error(`No live stream with id ${id}`);
    return s;
  };

  switch (sub) {
    case "list": {
      const now = await chainTime(provider);
      const streams = await caudal.listStreams();
      if (streams.length === 0) console.log("No live streams.");
      for (const s of streams) printStream(s, now);
      break;
    }
    case "create": {
      const [recipient, ada, minutes, startIn] = args;
      if (!recipient || !ada || !minutes) {
        throw new Error("usage: stream create <recipientAddress> <ada> <minutes> [startInMinutes]");
      }
      if (await topupOnDevnet(provider, address, "10000")) await waitForFunds(wallet);
      const now = await chainTime(provider);
      const start = now + Math.round(Number(startIn ?? "0") * 60_000);
      const end = start + Math.round(Number(minutes) * 60_000);
      const { built, id } = await caudal.createStream({
        recipient,
        total: parseAda(ada),
        start,
        end,
      });
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, address);
      console.log(`Stream ${id} created. tx: ${built.txHash}`);
      break;
    }
    case "claim": {
      const s = await findStream(args[0]);
      const { built, amount } = await caudal.claim(s);
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, address);
      console.log(`Claimed ${fmtAda(amount)} (asset units). tx: ${built.txHash}`);
      break;
    }
    case "cancel": {
      const s = await findStream(args[0]);
      const { built, toRecipient } = await caudal.cancel(s);
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, address);
      console.log(`Cancelled. Recipient paid ${fmtAda(toRecipient)}. tx: ${built.txHash}`);
      break;
    }
    default:
      throw new Error("usage: stream create|list|claim|cancel …");
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "new-wallet": {
      const words = MeshWallet.brew();
      console.log(Array.isArray(words) ? words.join(" ") : String(words));
      break;
    }
    case "address": {
      const env = requireEnv();
      const { wallet, provider } = await createWalletFromEnv(env);
      const address = await wallet.getChangeAddress();
      if (await topupOnDevnet(provider, address, "10000")) console.log("(funded from the devnet faucet)");
      console.log(address);
      break;
    }
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      const fee = Number(args[1] ?? String(DEFAULT_FEE_BPS));
      if (!Number.isSafeInteger(delay) || delay < 0 || !Number.isSafeInteger(fee) || fee < 0) {
        throw new Error("usage: settings-init [applyDelayMs] [feeBps]");
      }
      await settingsInit(delay, fee);
      break;
    }
    case "pause":
      await setConfig({ paused: true });
      break;
    case "unpause":
      await setConfig({ paused: false });
      break;
    case "set-fee": {
      const fee = Number(args[0]);
      if (!Number.isSafeInteger(fee) || fee < 0) throw new Error("usage: set-fee <bps>");
      await setConfig({ feeBps: fee });
      break;
    }
    case "stream":
      await streamCommand(args[0], args.slice(1));
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | new-wallet | address | settings-init | pause | unpause | set-fee | stream`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
