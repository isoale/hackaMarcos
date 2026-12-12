import { checkSignature, deserializeAddress, stringToHex } from "@meshsdk/core";

import type { HistoryEvent } from "./history.js";
import { accrued } from "./stream.js";

// Income passport: a statement of what a worker earned through Caudal, signed
// by the worker's own wallet (CIP-30 signData / CIP-8) and rebuilt from data
// that is already public on Cardano. It moves no funds and creates nothing
// on-chain. Anyone can check the signature and recompute every figure from the
// chain (the stream script's history), so a landlord or a lender can trust it
// without trusting the worker or Caudal.
//
// Idea and envelope format adapted from Marcos Zinga's caudal-app
// (github.com/marcoszinga94/caudal-app), rebuilt here on this repo's contract
// and history reader. Pure: no wallet, no network, safe for the browser.

export const PASSPORT_TYPE = "caudal.income.passport";
export const PASSPORT_VERSION = 1;

export type PassportNetwork = "preprod" | "mainnet" | "devnet";

/** One stream paid to the worker, as of the snapshot. Amounts in lovelace. */
export type PassportStream = {
  id: string;
  sender: string;
  total: string;
  start: number;
  end: number;
  status: "active" | "closed";
  closedAt: number | null;
  /** Accrued to the worker by the snapshot (closed: what they received). */
  earned: string;
  /** Already in the worker's wallet by the snapshot. */
  settled: string;
};

/** Totals. Lovelace amounts are decimal strings (exact, no float). */
export type PassportMetrics = {
  earned: string;
  settled: string;
  claimable: string;
  contracted: string;
  streams: number;
  activeStreams: number;
  closedStreams: number;
  employers: number;
  firstPayment: number | null;
  lastPayment: number | null;
  daysCovered: number;
  /** earned * 30 / daysCovered: a rate, not inflated for short histories. */
  averageMonthly: string;
};

export type PassportPayload = {
  type: typeof PASSPORT_TYPE;
  version: typeof PASSPORT_VERSION;
  network: PassportNetwork;
  worker: { address: string; pkh: string };
  protocol: { scriptAddress: string; policyId: string };
  /** POSIX ms: everything is computed as of this instant. */
  snapshotAt: number;
  metrics: PassportMetrics;
  /** Per-stream detail; left out in private mode (totals only). */
  streams?: PassportStream[];
  /** Transactions the figures come from. */
  sources: string[];
};

export type PassportSignature = { signature: string; key: string };
export type PassportEnvelope = { payload: PassportPayload; signature: PassportSignature };

const DAY_MS = 86_400_000;

/** The payment key hash of an address, or "" if it has none. */
export function paymentKeyHashOf(address: string): string {
  try {
    return deserializeAddress(address).pubKeyHash ?? "";
  } catch {
    return "";
  }
}

const sortValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((out, key) => {
        const item = (value as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = sortValue(item);
        return out;
      }, {});
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`Non-finite number in passport: ${value}`);
  }
  if (typeof value === "bigint") throw new Error("Use decimal strings for amounts");
  return value;
};

/** Canonical JSON (sorted keys, no spaces): the exact string that is signed. */
export const canonicalize = (value: unknown): string => JSON.stringify(sortValue(value));

/**
 * The worker's streams as of `snapshotAt`, rebuilt from the history. Events
 * after the snapshot are ignored, so the same history always gives the same
 * figures, whenever it is checked.
 */
export function incomeStreams(
  events: readonly HistoryEvent[],
  workerPkh: string,
  snapshotAt: number,
): { streams: PassportStream[]; sources: string[] } {
  const mine = events.filter(
    (e) => e.time <= snapshotAt && paymentKeyHashOf(e.recipient) === workerPkh,
  );
  const byId = new Map<string, HistoryEvent[]>();
  for (const e of mine) byId.set(e.id, [...(byId.get(e.id) ?? []), e]);

  const streams: PassportStream[] = [];
  const sources: string[] = [];
  for (const [id, evs] of byId) {
    const created = evs.find((e) => e.kind === "create");
    if (!created) continue; // history incomplete for this stream: leave it out
    const settled = evs.reduce((sum, e) => sum + e.toRecipient, 0n);
    const close = evs.find((e) => e.kind === "complete" || e.kind === "cancel");
    const earned = close
      ? settled
      : accrued(created.total, created.start, created.end, snapshotAt);
    streams.push({
      id,
      sender: created.sender,
      total: created.total.toString(),
      start: created.start,
      end: created.end,
      status: close ? "closed" : "active",
      closedAt: close ? close.time : null,
      earned: (earned > settled ? earned : settled).toString(),
      settled: settled.toString(),
    });
    sources.push(...evs.map((e) => e.tx));
  }
  streams.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  return { streams, sources: [...new Set(sources)].sort() };
}

export function passportMetrics(
  streams: readonly PassportStream[],
  snapshotAt: number,
): PassportMetrics {
  const sum = (f: (s: PassportStream) => string) =>
    streams.reduce((total, s) => total + BigInt(f(s)), 0n);
  const earned = sum((s) => s.earned);
  const settled = sum((s) => s.settled);
  const first = streams.length ? Math.min(...streams.map((s) => s.start)) : null;
  const last = streams.length
    ? Math.max(
        ...streams.map((s) =>
          s.status === "closed" ? (s.closedAt ?? s.end) : Math.min(snapshotAt, s.end),
        ),
      )
    : null;
  const daysCovered =
    first !== null && last !== null ? Math.max(1, Math.round((last - first) / DAY_MS)) : 0;
  return {
    earned: earned.toString(),
    settled: settled.toString(),
    claimable: (earned > settled ? earned - settled : 0n).toString(),
    contracted: sum((s) => s.total).toString(),
    streams: streams.length,
    activeStreams: streams.filter((s) => s.status === "active").length,
    closedStreams: streams.filter((s) => s.status === "closed").length,
    employers: new Set(streams.map((s) => paymentKeyHashOf(s.sender) || s.sender)).size,
    firstPayment: first,
    lastPayment: last,
    daysCovered,
    averageMonthly: (daysCovered > 0 ? (earned * 30n) / BigInt(daysCovered) : 0n).toString(),
  };
}

/** Build the payload a worker signs. */
export function buildPassport(input: {
  events: readonly HistoryEvent[];
  workerAddress: string;
  network: PassportNetwork;
  scriptAddress: string;
  policyId: string;
  snapshotAt: number;
  /** Totals only: no per-stream detail, no employer addresses. */
  privateMode?: boolean;
}): PassportPayload {
  const pkh = paymentKeyHashOf(input.workerAddress);
  if (!pkh) throw new Error("La dirección del trabajador no es una billetera normal (sin clave de pago).");
  const { streams, sources } = incomeStreams(input.events, pkh, input.snapshotAt);
  return {
    type: PASSPORT_TYPE,
    version: PASSPORT_VERSION,
    network: input.network,
    worker: { address: input.workerAddress, pkh },
    protocol: { scriptAddress: input.scriptAddress, policyId: input.policyId },
    snapshotAt: input.snapshotAt,
    metrics: passportMetrics(streams, input.snapshotAt),
    ...(input.privateMode ? {} : { streams }),
    sources,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse a passport file and check its shape. Throws an error a person can
 * read (in Spanish, the web app's language). */
export function parsePassport(text: string): PassportEnvelope {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("El archivo no es un JSON válido.");
  }
  if (!isRecord(raw) || !isRecord(raw.payload) || !isRecord(raw.signature)) {
    throw new Error("Esto no es un pasaporte de ingresos de Caudal.");
  }
  const p = raw.payload;
  if (p.type !== PASSPORT_TYPE || p.version !== PASSPORT_VERSION) {
    throw new Error("Tipo o versión de pasaporte no soportados.");
  }
  if (!["preprod", "mainnet", "devnet"].includes(String(p.network))) {
    throw new Error("El pasaporte es de una red desconocida.");
  }
  if (
    !isRecord(p.worker) ||
    typeof p.worker.address !== "string" ||
    typeof p.worker.pkh !== "string"
  ) {
    throw new Error("El pasaporte no tiene la dirección del trabajador.");
  }
  if (
    !isRecord(p.protocol) ||
    typeof p.protocol.scriptAddress !== "string" ||
    typeof p.protocol.policyId !== "string"
  ) {
    throw new Error("El pasaporte no dice de qué contrato es.");
  }
  if (typeof p.snapshotAt !== "number" || !Number.isFinite(p.snapshotAt)) {
    throw new Error("El pasaporte no tiene fecha.");
  }
  if (!isRecord(p.metrics) || !Array.isArray(p.sources)) {
    throw new Error("El pasaporte no tiene cifras.");
  }
  const s = raw.signature;
  if (typeof s.signature !== "string" || typeof s.key !== "string" || !s.signature || !s.key) {
    throw new Error("El pasaporte no está firmado.");
  }
  return {
    payload: p as unknown as PassportPayload,
    signature: { signature: s.signature, key: s.key },
  };
}

/** True when the worker's wallet signed exactly this payload. */
export async function verifyPassportSignature(envelope: PassportEnvelope): Promise<boolean> {
  const { payload, signature } = envelope;
  if (paymentKeyHashOf(payload.worker.address) !== payload.worker.pkh) return false;
  const message = canonicalize(payload);
  // Wallets differ on whether signData's payload is the text or its hex.
  for (const data of [message, stringToHex(message)]) {
    try {
      if (await checkSignature(data, signature, payload.worker.address)) return true;
    } catch {
      // try the other encoding
    }
  }
  return false;
}

export type PassportCheck = {
  signature: boolean;
  /** The passport is about this deployment (network, script, policy). */
  binding: { network: boolean; script: boolean; policy: boolean };
  /** Figures recomputed from the chain's history match the signed ones. */
  chain: "match" | "mismatch";
  mismatches: string[];
  recomputed: PassportMetrics;
};

/**
 * Full check: signature, that it is about `expected`, and every figure
 * recomputed from `events` (the stream script's history) as of the snapshot.
 */
export async function checkPassport(
  envelope: PassportEnvelope,
  events: readonly HistoryEvent[],
  expected: { network: PassportNetwork; scriptAddress: string; policyId: string },
): Promise<PassportCheck> {
  const p = envelope.payload;
  const again = buildPassport({
    events,
    workerAddress: p.worker.address,
    network: p.network,
    scriptAddress: p.protocol.scriptAddress,
    policyId: p.protocol.policyId,
    snapshotAt: p.snapshotAt,
    privateMode: p.streams === undefined,
  });
  const signed = p.metrics as Record<string, unknown>;
  const mismatches = (Object.keys(again.metrics) as (keyof PassportMetrics)[]).filter(
    (k) => canonicalize(again.metrics[k]) !== canonicalize(signed[k]),
  ) as string[];
  if (p.streams !== undefined && canonicalize(p.streams) !== canonicalize(again.streams)) {
    mismatches.push("streams");
  }
  return {
    signature: await verifyPassportSignature(envelope),
    binding: {
      network: p.network === expected.network,
      script: p.protocol.scriptAddress === expected.scriptAddress,
      policy: p.protocol.policyId === expected.policyId,
    },
    chain: mismatches.length === 0 ? "match" : "mismatch",
    mismatches,
    recomputed: again.metrics,
  };
}
