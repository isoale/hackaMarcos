import {
  BlockfrostProvider,
  KoiosProvider,
  BrowserWallet,
  checkSignature,
  customNetwork,
  stringToHex,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { entropyToMnemonic } from "bip39";

import {
  type CaudalDeployment,
  CaudalContract,
  caudalParamsFor,
  chainTime,
  KoiosChain,
  KoiosHistorySource,
  ProtocolSettings,
} from "../../off-chain/src/index.ts";
import { bootDemo, type DemoChain, sampleTx } from "./demo";

/** The demo's pre-opened sample stream tx ("" when none). */
export const demoSampleTx = () => sampleTx;

// Browser wiring: which chain, which provider, which wallet. Everything that
// builds transactions lives in ../off-chain/src and is shared with the CLI.

export type NetworkName = "devnet" | "preprod";

// A local devnet only works through the Vite dev server's proxy, so a
// production build (Vercel) defaults to preprod unless told otherwise.
const TARGET: NetworkName =
  import.meta.env.VITE_CARDANO_NETWORK === "preprod" ||
  (import.meta.env.PROD && import.meta.env.VITE_CARDANO_NETWORK !== "devnet")
    ? "preprod"
    : "devnet";

// deployments/<network>.json, written by `just -f off-chain/Justfile settings-init`.
const deploymentFiles = import.meta.glob<CaudalDeployment>(
  "../../deployments/*.json",
  {
    eager: true,
    import: "default",
  },
);

const fileFor = (network: NetworkName) =>
  Object.entries(deploymentFiles).find(([path]) =>
    path.endsWith(`/${network}.json`),
  )?.[1] ?? null;

/**
 * Simulated demo (see demo.ts): a public network with no contract deployed
 * yet (e.g. the published site before the preprod deploy), or VITE_DEMO=1.
 * It switches itself off once deployments/preprod.json is committed.
 */
export const SIM =
  import.meta.env.VITE_DEMO === "1" ||
  (TARGET === "preprod" &&
    (!fileFor("preprod") ||
      // ?demo: the simulated demo on demand, for visitors with no wallet.
      new URLSearchParams(location.search).has("demo")));

/** The real app is on a public network; the demo can be opened beside it. */
export const DEMO_ON_DEMAND = TARGET === "preprod" && !!fileFor("preprod");

/** The demo runs with the devnet's wiring (demo wallets, faucet, clock). */
export const NETWORK: NetworkName = SIM ? "devnet" : TARGET;

/** How the network is shown to people. */
export const NET_LABEL = SIM ? "DEMO" : NETWORK.toUpperCase();
export const NET_NAME = SIM ? "la demo simulada" : NETWORK;

let sim: { chain: DemoChain; deployment: CaudalDeployment } | null = null;

/** Boot the simulated demo (no-op unless SIM). */
export async function setupDemo(): Promise<void> {
  if (!SIM || sim) return;
  sim = await bootDemo({
    words: ensureDemoMnemonic,
    network: (chain) => resolveNetwork(chain as never),
  });
}

export function loadDeployment(): CaudalDeployment | null {
  if (SIM) return sim?.deployment ?? null;
  return fileFor(NETWORK);
}

const KOIOS_PROXY = `${location.origin}/koios/preprod`;

export type Provider = YaciProvider | BlockfrostProvider | KoiosProvider;

export function createProvider(): Provider {
  if (SIM) {
    if (!sim) throw new Error("La demo no arrancó.");
    return sim.chain as unknown as Provider;
  }
  if (NETWORK === "devnet") {
    // Proxied by the Vite dev server (see vite.config.ts).
    return new YaciProvider(
      `${location.origin}/devnet-api/api/v1/`,
      `${location.origin}/devnet-admin`,
    );
  }
  // Blockfrost if a project id is configured; otherwise Koios, which needs
  // no key (VITE_KOIOS_TOKEN is optional, for higher rate limits).
  const projectId = import.meta.env.VITE_BLOCKFROST_PROJECT_ID;
  if (projectId) return new BlockfrostProvider(projectId);
  const token = import.meta.env.VITE_KOIOS_TOKEN;
  // Through this site's own /koios proxy (vercel.json, vite.config.ts):
  // Koios's POST responses carry no CORS header.
  return new KoiosChain("preprod", token || undefined, KOIOS_PROXY);
}

/** What `StreamHistory` reads from: the provider, or Koios's adapter. */
export function historySource(provider: Provider): {
  get(path: string): Promise<unknown>;
} {
  if (provider instanceof KoiosProvider)
    return new KoiosHistorySource(
      KOIOS_PROXY,
      import.meta.env.VITE_KOIOS_TOKEN || undefined,
    );
  return provider;
}

/** Same derivation as off-chain/src/node.ts `resolveNetwork`. */
export async function resolveNetwork(
  provider: Provider,
): Promise<NetworkInput> {
  if (NETWORK !== "devnet") return NETWORK;
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error(
      "The devnet returned no latest block. Is `just dev` running?",
    );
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

/**
 * Devnet demo roles. Their mnemonics live in memory only: no seed phrase is
 * ever written to localStorage (a pasted admin key is gone on reload).
 */
export type DemoRole = "employer" | "worker" | "admin";

const memoryKeys = new Map<DemoRole, string[]>();
// Older versions kept demo phrases in localStorage: wipe those copies.
try {
  for (const r of ["employer", "worker", "admin"])
    localStorage.removeItem(`caudal.devnet.${r}`);
} catch {
  // storage unavailable: nothing to wipe
}

export function demoMnemonic(role: DemoRole): string[] | null {
  return memoryKeys.get(role) ?? null;
}

export function setDemoMnemonic(role: DemoRole, words: string[]) {
  if (NETWORK !== "devnet")
    throw new Error("Las billeteras demo solo existen en el devnet local.");
  memoryKeys.set(role, words);
}

/**
 * Devnet demo wallets come from a fixed seed, so every browser pointed at a
 * devnet gets the same Empleador and Trabajador: a stream
 * opened in one tab can be claimed in another. These keys are public by
 * construction and only ever used on the local devnet (the admin key is not
 * derived: it is imported from off-chain/.env.local).
 */
export function ensureDemoMnemonic(role: DemoRole): string[] {
  if (NETWORK !== "devnet")
    throw new Error("Las billeteras demo solo existen en el devnet local.");
  const deployment = loadDeployment();
  if (SIM || (deployment && role !== "admin")) {
    // Fixed seed: the same wallets survive a redeploy, a devnet reset or a
    // reload of the simulated demo. Derived here, never stored.
    const seed = SIM ? `caudal-sim-demo:${role}` : `caudal-devnet-demo:${role}`;
    const entropy = bytesToHex(sha256(new TextEncoder().encode(seed)));
    const words = entropyToMnemonic(entropy).split(" ");
    setDemoMnemonic(role, words);
    return words;
  }
  const existing = demoMnemonic(role);
  if (existing) return existing;
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  setDemoMnemonic(role, words);
  return words;
}

/**
 * Local devnet only: the admin key comes from the Vite dev server, which reads
 * off-chain/.env.local (see vite.config.ts). It is never typed into the page.
 */
export async function loadDevAdmin(): Promise<string[] | null> {
  if (SIM || !import.meta.env.DEV) return null;
  try {
    const res = await fetch("/__caudal/devnet-admin");
    if (!res.ok) return null;
    const { words } = (await res.json()) as { words?: string[] };
    if (!words || words.length < 12) return null;
    setDemoMnemonic("admin", words);
    return words;
  } catch {
    return null;
  }
}

/** Number in Argentine format (1.234,56). */
export function num(n: number, decimals = 2): string {
  return n.toLocaleString("es-AR", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** A fee in basis points as a percentage, es-AR ("0,3 %"). */
export function pct(bps: number): string {
  return `${(bps / 100).toLocaleString("es-AR", { maximumFractionDigits: 2 })} %`;
}

export async function demoWallet(
  provider: Provider,
  words: string[],
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export const FAUCET_URL =
  "https://docs.cardano.org/cardano-testnets/tools/faucet";

/**
 * Connect a CIP-30 wallet, refusing one on the wrong network: a wallet left on
 * Mainnet would otherwise connect to a test-network app.
 */
export async function cip30Wallet(name: string): Promise<BrowserWallet> {
  const wallet = await BrowserWallet.enable(name);
  const id = await wallet.getNetworkId();
  if (id !== 0)
    throw new Error(
      "WRONG_NETWORK: tu wallet está en Mainnet y esta app usa la red de prueba Preprod. En Lace: ⚙ Configuración → Red → Preprod. Después recargá esta página y conectá de nuevo.",
    );
  return wallet;
}

export function availableCip30() {
  return BrowserWallet.getInstalledWallets();
}

/** A bech32 Shelley address on the app's network, with a payment key. */
export function isValidAddress(address: string): boolean {
  const a = address.trim();
  const prefix =
    NETWORK === "devnet" || NETWORK === "preprod" ? "addr_test1" : "addr1";
  if (!a.startsWith(prefix)) return false;
  try {
    return deserializeAddress(a).pubKeyHash.length === 56;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ address book

export type Contact = { name: string; address: string };
const CONTACTS_KEY = `caudal.${NETWORK}.contacts`;

export function loadContacts(): Contact[] {
  try {
    return JSON.parse(localStorage.getItem(CONTACTS_KEY) ?? "[]") as Contact[];
  } catch {
    return [];
  }
}

export function saveContact(contact: Contact): Contact[] {
  const list = loadContacts().filter(
    (c) =>
      c.name.toLowerCase() !== contact.name.toLowerCase() &&
      c.address !== contact.address,
  );
  list.push(contact);
  localStorage.setItem(CONTACTS_KEY, JSON.stringify(list));
  return list;
}

export function removeContact(address: string): Contact[] {
  const list = loadContacts().filter((c) => c.address !== address);
  localStorage.setItem(CONTACTS_KEY, JSON.stringify(list));
  return list;
}

// ------------------------------------------------------- stream details
// Human details of a stream (worker name, concept, company). They are NOT
// put on-chain: the datum only holds addresses and amounts, so no personal
// data becomes public. This demo keeps them in the browser; a product would
// keep them in the employer's backend.

export type StreamMeta = {
  worker?: string;
  concept?: string;
  company?: string;
};
const META_KEY = `caudal.${NETWORK}.streamMeta`;

export function loadStreamMeta(): Record<string, StreamMeta> {
  try {
    return JSON.parse(localStorage.getItem(META_KEY) ?? "{}") as Record<
      string,
      StreamMeta
    >;
  } catch {
    return {};
  }
}

export function saveStreamMeta(
  id: string,
  meta: StreamMeta,
): Record<string, StreamMeta> {
  const all = loadStreamMeta();
  all[id] = meta;
  localStorage.setItem(META_KEY, JSON.stringify(all));
  return all;
}

// --------------------------------------------------- proof of control
// A worker proves they control their address by signing a message with their
// wallet (CIP-30 signData / CIP-8). Anyone can check the signature against the
// address, so the employer knows the stream goes to someone who can sign for
// it, with no KYC and nothing on-chain. Proofs are kept in this browser.

export type Proof = {
  address: string;
  message: string;
  key: string;
  signature: string;
  at: number;
};
const PROOFS_KEY = `caudal.${NETWORK}.proofs`;

export function proofMessage(address: string): string {
  return `Caudal: certifico que controlo ${address} y acepto cobrar por streaming.`;
}

export function loadProofs(): Record<string, Proof> {
  try {
    return JSON.parse(localStorage.getItem(PROOFS_KEY) ?? "{}") as Record<
      string,
      Proof
    >;
  } catch {
    return {};
  }
}

export async function signProof(
  wallet: Wallet,
  address: string,
): Promise<Proof> {
  const message = proofMessage(address);
  const sig = await (
    wallet as {
      signData(
        payload: string,
        address?: string,
      ): Promise<{ key: string; signature: string }>;
    }
  ).signData(message, address);
  const proof: Proof = {
    address,
    message,
    key: sig.key,
    signature: sig.signature,
    at: Date.now(),
  };
  const all = loadProofs();
  all[address] = proof;
  localStorage.setItem(PROOFS_KEY, JSON.stringify(all));
  return proof;
}

/** Keep a proof someone else signed (e.g. pasted from a payroll invite code). */
export function storeProof(proof: Proof) {
  const all = loadProofs();
  all[proof.address] = proof;
  localStorage.setItem(PROOFS_KEY, JSON.stringify(all));
}

/** True when `proof` is a valid signature of the expected message by `address`'s key. */
export async function verifyProof(
  proof: Proof | undefined,
  address: string,
): Promise<boolean> {
  if (
    !proof ||
    proof.address !== address ||
    proof.message !== proofMessage(address)
  )
    return false;
  const sig = { key: proof.key, signature: proof.signature };
  try {
    if (await checkSignature(proof.message, sig, address)) return true;
  } catch {
    // try the hex-encoded payload below
  }
  try {
    return await checkSignature(stringToHex(proof.message), sig, address);
  } catch {
    return false;
  }
}

/** Turn what a wallet or provider threw into a sentence a user can act on. */
export function friendlyError(e: unknown): string {
  const raw = String(
    (e as Error)?.message ?? (e as { info?: string })?.info ?? e,
  );
  if (raw.startsWith("WRONG_NETWORK: ")) return raw.slice(15);
  if (/No UTxOs found in wallet|collateral/i.test(raw))
    return NETWORK === "devnet"
      ? "Tu billetera no tiene ADA todavía. Tocá «+ Fondear» arriba a la derecha y probá de nuevo."
      : "Tu billetera no tiene ADA. Cargale ADA de prueba desde el faucet de preprod.";
  if (/insufficient|not enough|UTxO Balance/i.test(raw))
    return "Saldo insuficiente: el monto más la comisión, el depósito y el fee de red superan lo que tenés.";
  if (/paused/i.test(raw))
    return "El protocolo está en pausa: por ahora no se pueden abrir streams nuevos (cobrar y cancelar siguen funcionando).";
  if (/declined|rejected by user|user canceled/i.test(raw))
    return "Cancelaste la firma en la billetera.";
  if (/bech32|invalid address|Invalid.*address/i.test(raw))
    return "La dirección del trabajador no es válida.";
  if (/Settings UTxO not found/i.test(raw))
    return "No encuentro el protocolo en esta red. ¿Se reinició el devnet? Corré settings-init de nuevo.";
  if (/Network Error|ECONNREFUSED|Failed to fetch/i.test(raw))
    return "No hay conexión con la red. ¿Está corriendo `just devnet`?";
  return raw.length > 260 ? `${raw.slice(0, 260)}…` : raw;
}

// ------------------------------------------------------------ profile
/** How a wallet shows itself in this browser only: never on chain. */
export type Profile = { name?: string; color?: string };
const PROFILE_KEY = "caudal.profile.v1";

export function loadProfile(address: string | undefined): Profile {
  if (!address) return {};
  try {
    const all = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "{}") as Record<
      string,
      Profile
    >;
    return all[address] ?? {};
  } catch {
    return {};
  }
}

export function saveProfile(address: string, profile: Profile): Profile {
  let all: Record<string, Profile> = {};
  try {
    all = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "{}");
  } catch {
    /* start over */
  }
  const clean: Profile = {
    name: profile.name?.trim().slice(0, 40) || undefined,
    color: profile.color || undefined,
  };
  all[address] = clean;
  localStorage.setItem(PROFILE_KEY, JSON.stringify(all));
  return clean;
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

type Signable = {
  sign(): Promise<unknown>;
  submit(): Promise<unknown>;
  txHash: string;
};

export async function signAndSubmit(built: Signable): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Wait until a submitted tx's outputs are queryable. */
export async function waitForTx(
  provider: Provider,
  txHash: string,
  timeoutMs = 180_000,
) {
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

export async function lovelaceBalance(
  provider: Provider,
  address: string,
): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) =>
      sum +
      BigInt(
        u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
      ),
    0n,
  );
}

export function formatAda(lovelace: bigint, decimals = 6): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .slice(0, decimals);
  return `${negative ? "-" : ""}${whole.toLocaleString("es-AR")}${decimals > 0 ? `,${frac}` : ""}`;
}

export function shortAddr(address: string): string {
  return address.length > 24
    ? `${address.slice(0, 14)}…${address.slice(-8)}`
    : address;
}
