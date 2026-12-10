import { pubKeyAddress, resolveScriptHash, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { settingsRefFor } from "./settings.js";
import {
  accrued,
  addressToData,
  type CaudalParams,
  caudalScript,
  creationFee,
  decodeStreamDatum,
  type StreamDatum,
  streamDatumData,
  streamTokenName,
} from "./stream.js";

// Offline: the math, the stream id, the datum codec and script derivation are
// pure. Values mirror the Aiken tests in on-chain/validators/caudal.ak.

const ZERO_TX = "0000000000000000000000000000000000000000000000000000000000000000";
const PKH_A = "aa".repeat(28);
const PKH_B = "bb".repeat(28);
const PKH_E = "ee".repeat(28);
/** A base address (payment + stake key). */
const SENDER = serializeAddressObj(pubKeyAddress(PKH_A, PKH_E), 0);
/** An enterprise address (payment key only). */
const RECIPIENT = serializeAddressObj(pubKeyAddress(PKH_B), 0);

describe("Caudal math (mirrors on-chain)", () => {
  it("accrues linearly, rounding down, clamped to [0, total]", () => {
    expect(accrued(1_000_000_000n, 1_000_000, 2_000_000, 900_000)).toBe(0n);
    expect(accrued(1_000_000_000n, 1_000_000, 2_000_000, 1_000_001)).toBe(1_000n);
    expect(accrued(1_000_000_000n, 1_000_000, 2_000_000, 1_500_000)).toBe(500_000_000n);
    expect(accrued(7n, 0, 3, 1)).toBe(2n); // floor(7/3)
    expect(accrued(1_000_000_000n, 1_000_000, 2_000_000, 9_000_000)).toBe(1_000_000_000n);
  });

  it("is monotonic", () => {
    let last = -1n;
    for (let t = 0; t <= 3_000_000; t += 77_777) {
      const v = accrued(1_000_000_007n, 1_000_000, 2_000_000, t);
      expect(v >= last).toBe(true);
      last = v;
    }
  });

  it("charges the creation fee in basis points, rounded up", () => {
    expect(creationFee(1_000_000_000n, 30)).toBe(3_000_000n);
    expect(creationFee(333n, 30)).toBe(1n);
    expect(creationFee(333n, 0)).toBe(0n);
  });
});

describe("Stream id", () => {
  it("is blake2b_256(tx_id ++ u16be(index)), as on-chain", () => {
    // Same value as the Aiken test `stream_token_name_is_stable`.
    expect(streamTokenName({ txHash: ZERO_TX, outputIndex: 5 })).toBe(
      "611e3aae7d79620dfbd3ac59ecfde56276be1b281dcec05c85e80eed9251091d",
    );
    const a = streamTokenName({ txHash: ZERO_TX, outputIndex: 0 });
    const b = streamTokenName({ txHash: ZERO_TX, outputIndex: 1 });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("refuses an index that doesn't fit in two bytes", () => {
    expect(() => streamTokenName({ txHash: ZERO_TX, outputIndex: 70_000 })).toThrow();
  });
});

describe("Stream datum", () => {
  const datum: StreamDatum = {
    sender: SENDER,
    recipient: RECIPIENT,
    assetPolicy: "",
    assetName: "",
    total: 1_000_000_000n,
    start: 1_700_000_000_000,
    end: 1_700_003_600_000,
    withdrawn: 123n,
    deposit: 2_000_000n,
  };

  it("round-trips through CBOR, base and enterprise addresses alike", () => {
    const cbor = serializeData(streamDatumData(datum), "Mesh");
    expect(decodeStreamDatum(cbor, 0)).toEqual(datum);
  });

  it("encodes a key address as Constr0[Constr0[pkh], None]", () => {
    const data = addressToData(RECIPIENT) as { alternative: number; fields: unknown[] };
    expect(data.alternative).toBe(0);
    expect((data.fields[1] as { alternative: number }).alternative).toBe(1); // no stake
  });

  it("rejects a datum that is not a stream", () => {
    expect(() => decodeStreamDatum(serializeData([1, 2], "Mesh"), 0)).toThrow();
  });
});

describe.runIf(hasBundledBlueprint())("Stream script", () => {
  const params = (outputIndex: number, maxFeeBps = 100): CaudalParams => ({
    settings: settingsRefFor(
      {
        seedUtxo: { txHash: ZERO_TX, outputIndex },
        authKeyHash: "00000000000000000000000000000000000000000000000000000000",
        applyDelay: 0,
      },
      0,
    ),
    treasury: SENDER,
    maxFeeBps,
    minDeposit: 2_000_000n,
  });

  it("derives a policy id from the bundled blueprint", () => {
    expect(resolveScriptHash(caudalScript(params(0)), "V3")).toMatch(/^[0-9a-f]{56}$/);
  });

  it("binds the script to its Settings instance and its fee cap", () => {
    const base = resolveScriptHash(caudalScript(params(0)), "V3");
    expect(resolveScriptHash(caudalScript(params(1)), "V3")).not.toBe(base);
    expect(resolveScriptHash(caudalScript(params(0, 50)), "V3")).not.toBe(base);
  });
});
