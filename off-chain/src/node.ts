import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import { koiosUrl } from "./koios.js";
import {
  BlockfrostProvider,
  KoiosProvider,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { type CaudalDeployment, caudalParamsFor } from "./deployment.js";
import { chainTime, ProtocolSettings } from "./settings.js";
import { CaudalContract } from "./stream.js";

// Node-only helpers: reading configuration from the environment, persisting the
// deployment, and wiring up a provider + wallet. Importing this in a browser
// bundle would pull in `node:fs` (via dotenv); frontends import the package
// root and build their own CIP-30 wallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain, driven entirely by the shared ../.env:
//   • INDEXER_URL set → a local devnet is up (Yaci DevKit): YaciProvider, and
//     the faucet (YACI_ADMIN_URL) can fund wallets.
//   • INDEXER_URL absent → Demeter's Blockfrost-compatible API
//     (DEMETER_API_KEY), a Blockfrost project id (BLOCKFROST_PROJECT_ID), or
//     else Koios, which needs no key (KOIOS_TOKEN optional, for higher limits).
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "blockfrost-id"; projectId: string }
  | { kind: "koios"; network: Network; token?: string };

export type CaudalEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  { ok: true; env: CaudalEnv } | { ok: false; missing: string[] };

/**
 * Load configuration from the environment: the shared `../.env` (network and
 * connection details) and the gitignored `.env.local` (secrets), without
 * overriding anything already set in `process.env`.
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = {
      kind: "yaci",
      url: indexerUrl,
      adminUrl: adminUrl || undefined,
    };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    const projectId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
    if (apiKey) {
      provider = {
        kind: "blockfrost",
        url: demeterUrl(network in NETWORK_IDS ? network : "preprod", apiKey),
      };
    } else if (projectId) {
      provider = { kind: "blockfrost-id", projectId };
    } else {
      const token = (process.env.KOIOS_TOKEN ?? "").trim();
      provider = {
        kind: "koios",
        network: network in NETWORK_IDS ? network : "preprod",
        token: token || undefined,
      };
    }
  }

  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "blockfrost-id")
    return new BlockfrostProvider(config.projectId);
  if (config.kind === "koios") {
    return config.token
      ? new KoiosProvider(
          config.network === "mainnet" ? "api" : config.network,
          config.token,
        )
      : new KoiosProvider(koiosUrl(config.network));
  }
  // A URL (not a project id) selects Mesh's custom-endpoint mode.
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A public network is known by name. A local devnet
 * is described as a `customNetwork` with its own slot clock (it restarts with a
 * new genesis), from the indexer's `/genesis` when it serves one (else 1 s
 * slots) and the latest block's time and slot.
 */
export async function resolveNetwork(
  env: CaudalEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0)
      slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0)
      epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic))
      magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error(
      "The devnet returned no latest block to derive its slot timing",
    );
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

// ------------------------------- deployments ----------------------------------

const projectRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/** "devnet" on a local devnet, else the public network's name. */
export function deploymentName(env: CaudalEnv): string {
  return env.provider.kind === "yaci" ? "devnet" : env.network;
}

/**
 * Where a deployment is persisted: deployments/<name>.json at the project
 * root. It names only public chain data, so committing it is safe. A reset
 * devnet needs a fresh `just settings-init`.
 */
export function deploymentPath(name: string): string {
  return resolve(projectRoot, "deployments", `${name}.json`);
}

export function loadDeployment(name: string): CaudalDeployment | null {
  const path = deploymentPath(name);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as CaudalDeployment;
}

export function saveDeployment(deployment: CaudalDeployment): string {
  const path = deploymentPath(deployment.network);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
  return path;
}

/**
 * Wire up a provider (Yaci devnet or Blockfrost/Demeter, per the environment)
 * and a mnemonic-backed MeshWallet. The wallet and the contracts share this one
 * provider object on purpose: MeshWallet caches its UTxOs for 10 s through the
 * provider, and a submit clears that cache.
 */
export async function createWalletFromEnv(
  env: CaudalEnv,
  mnemonic: string[] = env.mnemonic,
): Promise<{ wallet: MeshWallet; provider: ChainProvider }> {
  const provider = createProvider(env.provider);
  const wallet = await walletFor(provider, env.networkId, mnemonic);
  return { wallet, provider };
}

/** A mnemonic wallet on an existing provider. */
export async function walletFor(
  provider: ChainProvider,
  networkId: 0 | 1,
  words: string[],
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

/** Wire up the provider, the wallet, the Settings instance and the contract. */
export async function createCaudalFromEnv(options: {
  env: CaudalEnv;
  deployment: CaudalDeployment;
}): Promise<{
  caudal: CaudalContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
  network: NetworkInput;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({
    provider,
    wallet,
    network,
    deployment: deployment.settings,
  });
  const caudal = new CaudalContract({
    provider,
    network,
    wallet,
    params: caudalParamsFor(deployment, env.networkId),
  });
  return { caudal, settings, wallet, provider, network };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). With
 * `address`, also wait until that address lists the tx's outputs.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some(
            (u) => u.input.txHash === txHash,
          ))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** Wait until the chain (its latest block) reaches `time` (POSIX ms). */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline)
      throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet. No-op on
 * public networks. `ada` is in ADA (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
