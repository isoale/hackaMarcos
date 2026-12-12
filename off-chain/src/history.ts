import { decodeStreamDatum, type StreamDatum } from "./stream.js";

// Caudal history: every Create, Claim and close of a stream, rebuilt from the
// chain (the transactions that touched the stream script address), not from
// what one browser happened to see. Works with any Blockfrost-compatible API
// (Blockfrost, Yaci Store). No Node-only dependencies.

export type HistoryKind = "create" | "claim" | "complete" | "cancel";

export type HistoryEvent = {
  tx: string;
  /** POSIX ms of the block. */
  time: number;
  kind: HistoryKind;
  /** Stream id (its NFT asset name). */
  id: string;
  sender: string;
  recipient: string;
  /** The stream's schedule (POSIX ms), on every event of that stream. */
  start: number;
  end: number;
  /** create: the total locked to stream. */
  total: bigint;
  /** create: the refundable deposit locked. complete/cancel: deposit returned. */
  deposit: bigint;
  /** create: protocol fee paid to the treasury. */
  fee: bigint;
  /** claim/complete/cancel: what reached the worker in this tx. */
  toRecipient: bigint;
  /** cancel: unstreamed remainder returned to the sender (deposit excluded). */
  refund: bigint;
};

type ApiAmount = { unit: string; quantity: string };
type ApiIo = {
  address: string;
  amount: ApiAmount[];
  /** CBOR hex, or the datum already decoded to Plutus JSON. */
  inline_datum?: string | object | null;
  collateral?: boolean;
  reference?: boolean;
};
export type ApiTxUtxos = { hash: string; inputs: ApiIo[]; outputs: ApiIo[] };

const lovelace = (io: ApiIo) =>
  BigInt(io.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

const nftOf = (io: ApiIo, policyId: string) =>
  io.amount
    .find((a) => a.unit.startsWith(policyId) && a.unit !== policyId && a.quantity === "1")
    ?.unit.slice(policyId.length);

function datumOf(io: ApiIo, networkId: number): StreamDatum | null {
  if (!io.inline_datum) return null;
  try {
    return decodeStreamDatum(io.inline_datum, networkId);
  } catch {
    return null;
  }
}

type Genuine = { io: ApiIo; id: string; d: StreamDatum };

/**
 * Classify one transaction that touched the stream script. Pure: everything
 * comes from the tx's inputs and outputs. Only genuine streams (holding the
 * policy's NFT and a decodable datum) are reported; look-alike UTxOs are
 * ignored, as the validator ignores them.
 */
export function classifyTx(
  tx: ApiTxUtxos,
  time: number,
  opts: { scriptAddress: string; policyId: string; treasury: string; networkId: number },
): HistoryEvent[] {
  const { scriptAddress, policyId, treasury, networkId } = opts;
  const genuine = (ios: ApiIo[]): Genuine[] =>
    ios
      .filter((io) => io.address === scriptAddress)
      .map((io) => ({ io, id: nftOf(io, policyId), d: datumOf(io, networkId) }))
      .filter((x): x is Genuine => !!x.id && !!x.d);
  const streamIns = genuine(tx.inputs.filter((i) => !i.collateral && !i.reference));
  const streamOuts = genuine(tx.outputs);

  const base = (id: string, d: StreamDatum) => ({
    tx: tx.hash,
    time,
    id,
    sender: d.sender,
    recipient: d.recipient,
    start: d.start,
    end: d.end,
    total: 0n,
    deposit: 0n,
    fee: 0n,
    toRecipient: 0n,
    refund: 0n,
  });
  const events: HistoryEvent[] = [];

  for (const out of streamOuts) {
    const prev = streamIns.find((i) => i.id === out.id);
    if (!prev) {
      // Create. The fee output is the first output at the treasury that is
      // not the stream itself (the creation tx pays it right after the stream).
      const feeOut = tx.outputs.find((o) => o !== out.io && o.address === treasury);
      events.push({
        ...base(out.id, out.d),
        kind: "create",
        total: out.d.total,
        deposit: out.d.deposit,
        fee: feeOut ? lovelace(feeOut) : 0n,
      });
    } else if (out.d.withdrawn > prev.d.withdrawn) {
      events.push({
        ...base(out.id, out.d),
        kind: "claim",
        toRecipient: out.d.withdrawn - prev.d.withdrawn,
      });
    }
  }

  for (const inp of streamIns) {
    if (streamOuts.some((o) => o.id === inp.id)) continue;
    // The stream closed (NFT burned). What is left in it is total - withdrawn.
    // In a block at or after `end` everything had accrued: whether it was the
    // recipient's final claim or a late Cancel, the worker got all of it. (The
    // final claim can only be valid from `end` on, and the recipient pays its
    // fee from the payout, so its output is NOT a reliable measure.)
    // Before `end` it was a Cancel, signed and paid for by the sender: what the
    // recipient's address received is the payout, the rest went back.
    const remaining = inp.d.total - inp.d.withdrawn;
    const paid = tx.outputs
      .filter((o) => o.address === inp.d.recipient)
      .reduce((sum, o) => sum + lovelace(o), 0n);
    const isAda = inp.d.assetPolicy === "";
    if (time < inp.d.end && isAda && paid < remaining) {
      // Cancel before the end: the sender got back the unstreamed part.
      events.push({
        ...base(inp.id, inp.d),
        kind: "cancel",
        toRecipient: paid,
        refund: remaining - paid,
        deposit: inp.d.deposit,
      });
    } else {
      // Everything reached the worker: the final claim, or a cancel after end.
      events.push({
        ...base(inp.id, inp.d),
        kind: "complete",
        toRecipient: remaining,
        deposit: inp.d.deposit,
      });
    }
  }
  return events;
}

type Getter = { get(path: string): Promise<unknown> };
type TxRef = { tx_hash: string; block_time: number };

/**
 * Incremental history reader. Keeps classified transactions in memory, so
 * each `refresh()` only downloads the transactions it has not seen yet.
 */
export class StreamHistory {
  private readonly seen = new Map<string, HistoryEvent[]>();

  constructor(
    private readonly provider: Getter,
    private readonly opts: {
      scriptAddress: string;
      policyId: string;
      treasury: string;
      networkId: number;
    },
  ) {}

  /** All events, oldest first. */
  async refresh(): Promise<HistoryEvent[]> {
    const list: TxRef[] = [];
    for (let page = 1; page <= 100; page++) {
      let batch: TxRef[];
      try {
        batch = (await this.provider.get(
          `addresses/${this.opts.scriptAddress}/transactions?count=100&page=${page}&order=asc`,
        )) as TxRef[];
      } catch (e) {
        // An address with no transactions yet is a 404 on Blockfrost.
        if (page === 1 && /404|not found/i.test(String((e as Error)?.message ?? e))) break;
        throw e;
      }
      if (!Array.isArray(batch) || batch.length === 0) break;
      list.push(...batch);
      if (batch.length < 100) break;
    }
    for (const { tx_hash, block_time } of list) {
      if (this.seen.has(tx_hash)) continue;
      const utxos = (await this.provider.get(`txs/${tx_hash}/utxos`)) as ApiTxUtxos;
      this.seen.set(tx_hash, classifyTx(utxos, Number(block_time) * 1000, this.opts));
    }
    return list.flatMap(({ tx_hash }) => this.seen.get(tx_hash) ?? []);
  }
}

export type AccountSummary = ReturnType<typeof summarize>;

/**
 * Totals from the history for one payment key hash (or the whole protocol
 * when `pkh` is omitted). `pkhOf` maps an address to its payment key hash.
 */
export function summarize(events: HistoryEvent[], pkhOf: (a: string) => string, pkh?: string) {
  const mine = (a: string) => pkh === undefined || pkhOf(a) === pkh;
  const s = {
    // As employer
    created: 0,
    committed: 0n,
    feesPaid: 0n,
    depositsLocked: 0n,
    paidToWorkers: 0n,
    refunded: 0n,
    depositsBack: 0n,
    // As worker
    received: 0n,
    claims: 0,
    // Both
    closed: 0,
  };
  for (const e of events) {
    if (e.kind === "create") {
      if (mine(e.sender)) {
        s.created += 1;
        s.committed += e.total;
        s.feesPaid += e.fee;
        s.depositsLocked += e.deposit;
      }
      continue;
    }
    if (mine(e.sender)) {
      s.paidToWorkers += e.toRecipient;
      s.refunded += e.refund;
      if (e.kind !== "claim") s.depositsBack += e.deposit;
    }
    if (mine(e.recipient)) {
      s.received += e.toRecipient;
      if (e.kind !== "cancel") s.claims += 1;
    }
    if (e.kind !== "claim" && (mine(e.sender) || mine(e.recipient))) s.closed += 1;
  }
  return s;
}
