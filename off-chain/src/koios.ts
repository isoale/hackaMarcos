import type { ApiTxUtxos } from "./history.js";

// Koios (https://koios.rest) needs no API key for its public tier, so the app
// and the CLI can reach preview/preprod/mainnet without signing up anywhere.
// Mesh's KoiosProvider covers UTxOs, submit and evaluation; this module adds
// the two Blockfrost-style reads `StreamHistory` uses, answered from Koios.
// fetch only: works in Node 18+ and in the browser.

export const koiosUrl = (network: "preview" | "preprod" | "mainnet") =>
  network === "mainnet"
    ? "https://api.koios.rest/api/v1"
    : `https://${network}.koios.rest/api/v1`;

type KoiosIo = {
  value: string;
  asset_list?: {
    policy_id: string;
    asset_name: string | null;
    quantity: string;
  }[];
  inline_datum?: { bytes: string } | null;
  payment_addr: { bech32: string };
};
type KoiosTx = { tx_hash: string; inputs: KoiosIo[]; outputs: KoiosIo[] };

const toIo = (io: KoiosIo) => ({
  address: io.payment_addr.bech32,
  amount: [
    { unit: "lovelace", quantity: io.value },
    ...(io.asset_list ?? []).map((a) => ({
      unit: a.policy_id + (a.asset_name ?? ""),
      quantity: a.quantity,
    })),
  ],
  inline_datum: io.inline_datum?.bytes ?? null,
});

/** A `{ get(path) }` source for `StreamHistory`, backed by Koios. */
export class KoiosHistorySource {
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Koios ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async get(path: string): Promise<unknown> {
    const list = path.match(/^addresses\/([^/?]+)\/transactions\?.*page=(\d+)/);
    if (list) {
      // Koios returns up to 1000 rows in one call; later "pages" are empty.
      if (list[2] !== "1") return [];
      const rows = await this.post<{ tx_hash: string; block_time: number }[]>(
        "address_txs",
        {
          _addresses: [list[1]],
        },
      );
      return rows
        .map((r) => ({ tx_hash: r.tx_hash, block_time: r.block_time }))
        .sort((a, b) => a.block_time - b.block_time);
    }
    const utxos = path.match(/^txs\/([0-9a-f]+)\/utxos$/);
    if (utxos) {
      const [tx] = await this.post<KoiosTx[]>("tx_info", {
        _tx_hashes: [utxos[1]],
        _inputs: true,
        _scripts: true,
        _assets: true,
      });
      if (!tx) throw new Error(`Koios: tx ${utxos[1]} not found`);
      // Koios lists collateral and reference inputs separately.
      const out: ApiTxUtxos = {
        hash: tx.tx_hash,
        inputs: tx.inputs.map(toIo),
        outputs: tx.outputs.map(toIo),
      };
      return out;
    }
    throw new Error(`KoiosHistorySource: unsupported path ${path}`);
  }
}
