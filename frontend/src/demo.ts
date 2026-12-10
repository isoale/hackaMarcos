import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  MeshWallet,
  type NetworkInput,
  type Protocol,
  type UTxO,
} from "@meshsdk/core";
import { Serialization } from "@meshsdk/core-cst";

import {
  CaudalContract,
  type CaudalDeployment,
  caudalParamsFor,
  DEFAULT_FEE_BPS,
  DEFAULT_MAX_FEE_BPS,
  DEFAULT_MIN_DEPOSIT,
  launchSettings,
} from "../../off-chain/src/index.ts";

// Simulated demo: while the published site has no contract deployed on a
// public network, the app runs on an in-memory ledger in the browser.
// Transactions are still built by the same code and their Plutus scripts are
// still evaluated (the contract's rules apply), but nothing is broadcast: no
// blockchain, no real ADA, and everything resets on reload. Keys live in
// memory only.

type ApiAmount = { unit: string; quantity: string };
type ApiIo = {
  address: string;
  amount: ApiAmount[];
  inline_datum: string | null;
};
type TxRecord = {
  hash: string;
  time: number;
  inputs: ApiIo[];
  outputs: ApiIo[];
};

const toIo = (u: UTxO): ApiIo => ({
  address: u.output.address,
  amount: u.output.amount,
  inline_datum: u.output.plutusData ?? null,
});

const randomHash = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** An in-memory UTxO ledger with the provider surface the app uses. */
export class DemoChain {
  private readonly utxos = new Map<string, UTxO>();
  private readonly txs: TxRecord[] = [];
  /** Called after every change (the demo saves itself). */
  onChange: () => void = () => {};

  toJSON() {
    return { utxos: [...this.utxos.entries()], txs: this.txs };
  }

  static fromJSON(data: {
    utxos: [string, UTxO][];
    txs: TxRecord[];
  }): DemoChain {
    const chain = new DemoChain();
    for (const [k, u] of data.utxos) chain.utxos.set(k, u);
    chain.txs.push(...data.txs);
    return chain;
  }

  private nowSec() {
    return Math.floor(Date.now() / 1000);
  }

  // ---------------------------------------------------------------- fetcher
  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (u) =>
        u.output.address === address &&
        (!asset || u.output.amount.some((a) => a.unit === asset)),
    );
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (u) =>
        u.input.txHash === hash &&
        (index === undefined || u.input.outputIndex === index),
    );
  }

  async fetchProtocolParameters(): Promise<Protocol> {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }

  async fetchCostModels(): Promise<number[][]> {
    return [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ];
  }

  /** The Blockfrost-style reads the app makes (latest block, history). */
  async get(path: string): Promise<unknown> {
    if (path === "blocks/latest") {
      const t = this.nowSec();
      return { slot: t, time: t, height: this.txs.length };
    }
    const list = path.match(/^addresses\/([^/?]+)\/transactions\?.*page=(\d+)/);
    if (list) {
      if (list[2] !== "1") return [];
      const touches = (io: ApiIo) => io.address === list[1];
      return this.txs
        .filter((t) => t.inputs.some(touches) || t.outputs.some(touches))
        .map((t) => ({ tx_hash: t.hash, block_time: t.time }));
    }
    const utxos = path.match(/^txs\/([0-9a-f]+)\/utxos$/);
    if (utxos) {
      const t = this.txs.find((x) => x.hash === utxos[1]);
      if (!t) throw new Error("404 not found");
      return { hash: t.hash, inputs: t.inputs, outputs: t.outputs };
    }
    throw new Error(`404 not found: ${path}`);
  }

  // -------------------------------------------------------------- submitter
  async submitTx(txHex: string): Promise<string> {
    const tx = Serialization.Transaction.fromCbor(Serialization.TxCBOR(txHex));
    const body = tx.body();
    const hash = String(body.hash());
    const spent: UTxO[] = [];
    for (const input of body.inputs().values()) {
      const key = `${input.transactionId()}#${Number(input.index())}`;
      const u = this.utxos.get(key);
      if (!u) throw new Error(`Demo: la entrada ${key} ya fue gastada`);
      spent.push(u);
    }
    for (const u of spent)
      this.utxos.delete(`${u.input.txHash}#${u.input.outputIndex}`);
    const created: UTxO[] = body.outputs().map((out, i) => {
      const value = out.amount();
      const amount: ApiAmount[] = [
        { unit: "lovelace", quantity: value.coin().toString() },
      ];
      for (const [unit, q] of value.multiasset() ?? new Map())
        amount.push({ unit: String(unit), quantity: q.toString() });
      return {
        input: { txHash: hash, outputIndex: i },
        output: {
          address: out.address().toBech32(),
          amount,
          plutusData: out.datum()?.asInlineData()?.toCbor(),
          scriptRef: out.scriptRef()?.toCbor(),
          scriptHash: out.scriptRef()?.hash(),
        },
      };
    });
    for (const u of created)
      this.utxos.set(`${hash}#${u.input.outputIndex}`, u);
    this.txs.push({
      hash,
      time: this.nowSec(),
      inputs: spent.map(toIo),
      outputs: created.map(toIo),
    });
    this.onChange();
    return hash;
  }

  /** The demo faucet. */
  async addressTopup(address: string, ada: string): Promise<void> {
    const txHash = randomHash();
    this.utxos.set(`${txHash}#0`, {
      input: { txHash, outputIndex: 0 },
      output: {
        address,
        amount: [
          {
            unit: "lovelace",
            quantity: (BigInt(ada) * 1_000_000n).toString(),
          },
        ],
      },
    });
    this.onChange();
  }
}

// ------------------------------------------------------------------ boot

type Signable = { sign(): Promise<unknown>; submit(): Promise<unknown> };

const walletOf = async (chain: DemoChain, words: string[]) => {
  const w = new MeshWallet({
    networkId: 0,
    fetcher: chain as never,
    submitter: chain as never,
    key: { type: "mnemonic", words },
  });
  await w.init();
  return w;
};

const submit = async (built: Signable) => {
  await built.sign();
  await built.submit();
};

/**
 * Launch the protocol on a fresh in-memory chain and fund the three demo
 * roles; then open one stream so the demo has something flowing.
 */
/** The tx of the sample stream opened at boot (the tour ignores it). */
export let sampleTx = "";

// The demo survives a reload: the ledger (UTxOs and history, never keys) is
// kept in localStorage. The demo keys are derived from fixed public seeds.
const STORE = "caudal.sim.v1";

type Saved = {
  chain: ReturnType<DemoChain["toJSON"]>;
  deployment: CaudalDeployment;
  sampleTx: string;
};

function save(chain: DemoChain, deployment: CaudalDeployment) {
  try {
    const data: Saved = { chain: chain.toJSON(), deployment, sampleTx };
    localStorage.setItem(STORE, JSON.stringify(data));
  } catch {
    // storage full or unavailable: the demo just won't survive a reload
  }
}

/** Forget the saved demo and start over. */
export function resetDemo() {
  try {
    localStorage.removeItem(STORE);
  } catch {
    // nothing saved
  }
  location.reload();
}

export async function bootDemo(deps: {
  words: (role: "employer" | "worker" | "admin") => string[];
  network: (chain: DemoChain) => Promise<NetworkInput>;
}): Promise<{ chain: DemoChain; deployment: CaudalDeployment }> {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) {
      const saved = JSON.parse(raw) as Saved;
      const chain = DemoChain.fromJSON(saved.chain);
      sampleTx = saved.sampleTx;
      chain.onChange = () => save(chain, saved.deployment);
      return { chain, deployment: saved.deployment };
    }
  } catch {
    // a broken save: start a fresh demo
  }
  const chain = new DemoChain();
  const admin = await walletOf(chain, deps.words("admin"));
  const adminAddr = await admin.getChangeAddress();
  await chain.addressTopup(adminAddr, "10000");
  const network = await deps.network(chain);

  const { built, deployment: settings } = await launchSettings({
    provider: chain as never,
    wallet: admin,
    network,
    applyDelay: 0,
    config: { paused: false, feeBps: DEFAULT_FEE_BPS },
  });
  await submit(built);
  const deployment: CaudalDeployment = {
    network: "devnet",
    settings,
    treasury: adminAddr,
    maxFeeBps: DEFAULT_MAX_FEE_BPS,
    minDeposit: DEFAULT_MIN_DEPOSIT.toString(),
  };

  const employer = await walletOf(chain, deps.words("employer"));
  const worker = await walletOf(chain, deps.words("worker"));
  await chain.addressTopup(await employer.getChangeAddress(), "10000");
  await chain.addressTopup(await worker.getChangeAddress(), "100");

  try {
    const contract = new CaudalContract({
      provider: chain as never,
      network,
      wallet: employer,
      params: caudalParamsFor(deployment, 0),
    });
    const start = Date.now() - 2 * 60_000;
    const { built: first } = await contract.createStream({
      recipient: await worker.getChangeAddress(),
      total: 500_000_000n,
      start,
      end: start + 60 * 60_000,
    });
    await submit(first);
    sampleTx = first.txHash;
  } catch (e) {
    // The demo still works without the sample stream.
    console.warn("Demo: no pude abrir el stream de ejemplo", e);
  }
  chain.onChange = () => save(chain, deployment);
  save(chain, deployment);
  return { chain, deployment };
}
