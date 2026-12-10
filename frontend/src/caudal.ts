import {
  BlockfrostProvider,
  BrowserWallet,
  customNetwork,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import {
  type CaudalDeployment,
  CaudalContract,
  caudalParamsFor,
  chainTime,
  ProtocolSettings,
} from "../../off-chain/src/index.ts";

// Browser wiring: which chain, which provider, which wallet. Everything that
// builds transactions lives in ../off-chain/src and is shared with the CLI.

export type NetworkName = "devnet" | "preprod";

export const NETWORK: NetworkName =
  import.meta.env.VITE_CARDANO_NETWORK === "preprod" ? "preprod" : "devnet";

// deployments/<network>.json, written by `just -f off-chain/Justfile settings-init`.
const deploymentFiles = import.meta.glob<CaudalDeployment>("../../deployments/*.json", {
  eager: true,
  import: "default",
});

export function loadDeployment(): CaudalDeployment | null {
  const entry = Object.entries(deploymentFiles).find(([path]) =>
    path.endsWith(`/${NETWORK}.json`),
  );
  return entry ? entry[1] : null;
}

export type Provider = YaciProvider | BlockfrostProvider;

export function createProvider(): Provider {
  if (NETWORK === "devnet") {
    // Proxied by the Vite dev server (see vite.config.ts).
    return new YaciProvider(
      `${location.origin}/devnet-api/api/v1/`,
      `${location.origin}/devnet-admin`,
    );
  }
  const projectId = import.meta.env.VITE_BLOCKFROST_PROJECT_ID;
  if (!projectId) throw new Error("Set VITE_BLOCKFROST_PROJECT_ID in frontend/.env.local");
  return new BlockfrostProvider(projectId);
}

/** Same derivation as off-chain/src/node.ts `resolveNetwork`. */
export async function resolveNetwork(provider: Provider): Promise<NetworkInput> {
  if (NETWORK !== "devnet") return NETWORK;
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block. Is `just dev` running?");
  }
  return customNetwork({
    name: "devnet",
    systemStart: time * 1000 - slot * 1000,
    slotLengthMs: 1000,
    epochLength: 432000,
  });
}

// --------------------------------- wallets -----------------------------------

export type Wallet = MeshWallet | BrowserWallet;

/** Devnet demo roles, each a throwaway mnemonic kept in localStorage. */
export type DemoRole = "employer" | "worker" | "admin";

const storageKey = (role: DemoRole) => `caudal.devnet.${role}`;

export function demoMnemonic(role: DemoRole): string[] | null {
  const raw = localStorage.getItem(storageKey(role));
  return raw ? raw.trim().split(/\s+/) : null;
}

export function setDemoMnemonic(role: DemoRole, words: string[]) {
  localStorage.setItem(storageKey(role), words.join(" "));
}

export function ensureDemoMnemonic(role: DemoRole): string[] {
  const existing = demoMnemonic(role);
  if (existing) return existing;
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  setDemoMnemonic(role, words);
  return words;
}

export async function demoWallet(provider: Provider, words: string[]): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export async function cip30Wallet(name: string): Promise<BrowserWallet> {
  return BrowserWallet.enable(name);
}

export function availableCip30() {
  return BrowserWallet.getInstalledWallets();
}

export function paymentKeyHash(address: string): string {
  try {
    return deserializeAddress(address).pubKeyHash;
  } catch {
    return "";
  }
}

// --------------------------------- session -----------------------------------

export type Session = {
  provider: Provider;
  network: NetworkInput;
  deployment: CaudalDeployment;
  wallet: Wallet;
  address: string;
  pkh: string;
  caudal: CaudalContract;
  settings: ProtocolSettings;
};

export async function openSession(
  provider: Provider,
  network: NetworkInput,
  deployment: CaudalDeployment,
  wallet: Wallet,
): Promise<Session> {
  const address = await wallet.getChangeAddress();
  const networkId = NETWORK === "devnet" || NETWORK === "preprod" ? 0 : 1;
  const caudal = new CaudalContract({
    provider,
    network,
    wallet,
    params: caudalParamsFor(deployment, networkId),
  });
  const settings = new ProtocolSettings({
    provider,
    wallet,
    network,
    deployment: deployment.settings,
  });
  return {
    provider,
    network,
    deployment,
    wallet,
    address,
    pkh: paymentKeyHash(address),
    caudal,
    settings,
  };
}

// ------------------------------- tx helpers ----------------------------------

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Signable = { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string };

export async function signAndSubmit(built: Signable): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Wait until a submitted tx's outputs are queryable. */
export async function waitForTx(provider: Provider, txHash: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await wait(2_000);
  }
  throw new Error(`Timed out waiting for ${txHash}`);
}

/** Wait until the chain's clock (latest block time) reaches `ms`. */
export async function waitUntilChain(provider: Provider, ms: number) {
  while ((await chainTime(provider)) < ms) await wait(3_000);
}

export async function lovelaceBalance(provider: Provider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) =>
      sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

export function formatAda(lovelace: bigint, decimals = 6): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").slice(0, decimals);
  return `${negative ? "-" : ""}${whole.toLocaleString("es-AR")}${decimals > 0 ? `,${frac}` : ""}`;
}

export function shortAddr(address: string): string {
  return address.length > 24 ? `${address.slice(0, 14)}…${address.slice(-8)}` : address;
}
