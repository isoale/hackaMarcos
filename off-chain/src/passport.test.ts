import { MeshWallet } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import type { HistoryEvent } from "./history.js";
import {
  buildPassport,
  canonicalize,
  checkPassport,
  type PassportEnvelope,
  paymentKeyHashOf,
  parsePassport,
  verifyPassportSignature,
} from "./passport.js";

// Income passport tests. Several cases are adapted from Marcos Zinga's
// caudal-app (canonical form, signature, tampering), on this repo's format.

const SCRIPT = "addr_test1wql5n6a7rryrnu56qwca8yg7fxl4kawztec28ysm6se742sx2ghx7";
const POLICY = "3f49ebbe18c839f29a03b1d3911e49bf5b75c25e70a3921bd433eaaa";
const EMPLOYER =
  "addr_test1qqmd8adhywn64pxp274l4s7fknp9ad2q9a3m90rzzcmavpfkwnue2mczylvd97kwu2tgxe3ajxy04kw7ytjaclslyjqsyqmv9e";
const OTHER =
  "addr_test1qzv67t73zszwc4hhr0qmn2rxczs8mthp88gal372nd42m0vucw9y6uqts2z8szaye7u6vtjcd3r42jr7d33mrvaq9d0qv8dq9k";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);
const SNAP = T0 + 30 * DAY;

let wallet: MeshWallet;
let worker: string;

const newWallet = async () => {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(/\s+/);
  const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await w.init();
  return w;
};

beforeAll(async () => {
  wallet = await newWallet();
  worker = await wallet.getChangeAddress();
});

const ev = (
  e: Partial<HistoryEvent> & Pick<HistoryEvent, "kind" | "id" | "time">,
): HistoryEvent => ({
  tx: `${e.kind}-${e.id}-${e.time}`,
  sender: EMPLOYER,
  recipient: worker,
  start: T0,
  end: T0 + 60 * DAY,
  total: 0n,
  deposit: 0n,
  fee: 0n,
  toRecipient: 0n,
  refund: 0n,
  ...e,
});

/** A 600 ADA stream over 60 days (half accrued at the snapshot, 100 claimed),
 * a 50 ADA stream cancelled after paying 20, one for someone else, and a claim
 * after the snapshot that must not count. */
const history = (): HistoryEvent[] => {
  const b = { start: T0 + DAY, end: T0 + 11 * DAY };
  return [
    ev({ kind: "create", id: "a", time: T0, total: 600_000_000n }),
    ev({ kind: "claim", id: "a", time: T0 + 10 * DAY, toRecipient: 100_000_000n }),
    ev({ kind: "create", id: "b", time: T0 + DAY, ...b, total: 50_000_000n }),
    ev({
      kind: "cancel",
      id: "b",
      time: T0 + 5 * DAY,
      ...b,
      toRecipient: 20_000_000n,
      refund: 30_000_000n,
    }),
    ev({ kind: "create", id: "c", time: T0, recipient: OTHER, total: 999_000_000n }),
    ev({ kind: "claim", id: "a", time: SNAP + DAY, toRecipient: 10_000_000n }),
  ];
};

const build = (privateMode = false) =>
  buildPassport({
    events: history(),
    workerAddress: worker,
    network: "preprod",
    scriptAddress: SCRIPT,
    policyId: POLICY,
    snapshotAt: SNAP,
    privateMode,
  });

const sign = async (payload = build()): Promise<PassportEnvelope> => ({
  payload,
  signature: await wallet.signData(canonicalize(payload), worker),
});

const expected = { network: "preprod" as const, scriptAddress: SCRIPT, policyId: POLICY };

describe("canonicalize", () => {
  it("sorts keys at every level, so the signed string does not depend on key order", () => {
    expect(canonicalize({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: "z" } })).toBe(
      '{"a":{"c":"z","d":[2,{"x":0,"y":1}]},"b":1}',
    );
  });
  it("rejects non-finite numbers and raw bigints", () => {
    expect(() => canonicalize({ a: Number.NaN })).toThrow();
    expect(() => canonicalize({ a: 1n })).toThrow();
  });
});

describe("buildPassport", () => {
  it("counts only this worker's streams, as of the snapshot", () => {
    const p = build();
    expect(p.worker.pkh).toBe(paymentKeyHashOf(worker));
    expect(p.metrics).toMatchObject({
      streams: 2,
      activeStreams: 1,
      closedStreams: 1,
      employers: 1,
      // a: 300 ADA accrued at day 30; b: the 20 ADA it paid before the cancel
      earned: "320000000",
      // 100 claimed from a + 20 paid by b (the claim after the snapshot is out)
      settled: "120000000",
      claimable: "200000000",
      contracted: "650000000",
      daysCovered: 30,
    });
    expect(p.streams?.map((s) => [s.id, s.status])).toEqual([
      ["a", "active"],
      ["b", "closed"],
    ]);
    expect(p.sources).not.toContain(`create-c-${T0}`);
  });

  it("private mode keeps the totals and drops the per-stream detail", () => {
    const p = build(true);
    expect(p.streams).toBeUndefined();
    expect(p.metrics.earned).toBe("320000000");
  });
});

describe("signature and chain check", () => {
  it("accepts the worker's own signature and matching figures", async () => {
    const env = parsePassport(JSON.stringify(await sign()));
    expect(await verifyPassportSignature(env)).toBe(true);
    const check = await checkPassport(env, history(), expected);
    expect(check).toMatchObject({
      signature: true,
      binding: { network: true, script: true, policy: true },
      chain: "match",
      mismatches: [],
    });
  });

  it("detects an inflated figure: the signature breaks and the chain disagrees", async () => {
    const env = await sign();
    const forged: PassportEnvelope = {
      ...env,
      payload: { ...env.payload, metrics: { ...env.payload.metrics, earned: "999000000" } },
    };
    expect(await verifyPassportSignature(forged)).toBe(false);
    const check = await checkPassport(forged, history(), expected);
    expect(check.chain).toBe("mismatch");
    expect(check.mismatches).toContain("earned");
  });

  it("rejects a passport for this worker signed by another wallet", async () => {
    const other = await newWallet();
    const payload = build();
    const env: PassportEnvelope = {
      payload,
      signature: await other.signData(canonicalize(payload), await other.getChangeAddress()),
    };
    expect(await verifyPassportSignature(env)).toBe(false);
  });

  it("flags a passport about another contract or network", async () => {
    const check = await checkPassport(await sign(), history(), {
      network: "mainnet",
      scriptAddress: "addr_test1other",
      policyId: POLICY,
    });
    expect(check.binding).toEqual({ network: false, script: false, policy: true });
  });

  it("rejects files that are not a signed passport", () => {
    expect(() => parsePassport("not json")).toThrow(/JSON/);
    expect(() => parsePassport("{}")).toThrow();
    expect(() =>
      parsePassport(JSON.stringify({ payload: build(), signature: { signature: "", key: "" } })),
    ).toThrow(/firmado/);
  });
});
