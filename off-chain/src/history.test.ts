import { pubKeyAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { type ApiTxUtxos, classifyTx, summarize } from "./history.js";
import { type StreamDatum, streamDatumData } from "./stream.js";

// classifyTx reads a Blockfrost-shaped tx and names what happened to each
// genuine stream in it. Amounts in lovelace.

const PKH_S = "a".repeat(56);
const PKH_R = "b".repeat(56);
const PKH_T = "c".repeat(56);
const SENDER = serializeAddressObj(pubKeyAddress(PKH_S), 0);
const RECIPIENT = serializeAddressObj(pubKeyAddress(PKH_R), 0);
const TREASURY = serializeAddressObj(pubKeyAddress(PKH_T), 0);
const SCRIPT = "addr_test1wz0tvpekmaeyq4hqd0garstq8e9yqg0jjnvucspqklrpm5s5vgpk9";
const POLICY = "9e".repeat(28);
const ID = "11".repeat(32);
const opts = { scriptAddress: SCRIPT, policyId: POLICY, treasury: TREASURY, networkId: 0 };

const datum = (withdrawn: bigint): StreamDatum => ({
  sender: SENDER,
  recipient: RECIPIENT,
  assetPolicy: "",
  assetName: "",
  total: 100_000_000n,
  start: 0,
  end: 60_000,
  withdrawn,
  deposit: 3_000_000n,
});
const io = (address: string, lovelace: bigint, d?: StreamDatum, nft = true) => ({
  address,
  amount: [
    { unit: "lovelace", quantity: lovelace.toString() },
    ...(nft && d ? [{ unit: POLICY + ID, quantity: "1" }] : []),
  ],
  inline_datum: d ? serializeData(streamDatumData(d), "Mesh") : null,
});
const stream = (withdrawn: bigint, nft = true) =>
  io(SCRIPT, 3_000_000n + 100_000_000n - withdrawn, datum(withdrawn), nft);

describe("classifyTx", () => {
  it("reads a create with its fee and deposit", () => {
    const tx: ApiTxUtxos = {
      hash: "t1",
      inputs: [io(SENDER, 500_000_000n)],
      outputs: [stream(0n), io(TREASURY, 1_000_000n), io(SENDER, 395_000_000n)],
    };
    const [e] = classifyTx(tx, 1000, opts);
    expect(e).toMatchObject({ kind: "create", total: 100_000_000n, deposit: 3_000_000n, fee: 1_000_000n });
  });

  it("reads a partial claim as the change in withdrawn", () => {
    const tx: ApiTxUtxos = { hash: "t2", inputs: [stream(10n)], outputs: [stream(40_000_000n), io(RECIPIENT, 1n)] };
    expect(classifyTx(tx, 0, opts)).toMatchObject([{ kind: "claim", toRecipient: 39_999_990n }]);
  });

  it("reads the final claim as a completed stream with the deposit back", () => {
    // The recipient pays the fee out of the payout: its output is a bit less
    // than what remained. After `end` it is still the whole remainder.
    const tx: ApiTxUtxos = {
      hash: "t3",
      inputs: [stream(60_000_000n)],
      outputs: [io(SENDER, 3_000_000n), io(RECIPIENT, 39_600_000n)],
    };
    expect(classifyTx(tx, 61_000, opts)).toMatchObject([
      { kind: "complete", toRecipient: 40_000_000n, deposit: 3_000_000n },
    ]);
  });

  it("reads a cancel: payout to the worker, the rest refunded", () => {
    const tx: ApiTxUtxos = {
      hash: "t4",
      inputs: [stream(0n)],
      outputs: [io(RECIPIENT, 25_000_000n), io(SENDER, 77_000_000n)],
    };
    expect(classifyTx(tx, 0, opts)).toMatchObject([
      { kind: "cancel", toRecipient: 25_000_000n, refund: 75_000_000n, deposit: 3_000_000n },
    ]);
  });

  it("ignores look-alike UTxOs without the NFT", () => {
    const tx: ApiTxUtxos = { hash: "t5", inputs: [io(SENDER, 9n)], outputs: [stream(0n, false)] };
    expect(classifyTx(tx, 0, opts)).toEqual([]);
  });

  it("summarizes per account", () => {
    const events = [
      ...classifyTx({ hash: "a", inputs: [io(SENDER, 1n)], outputs: [stream(0n), io(TREASURY, 1_000_000n)] }, 0, opts),
      ...classifyTx({ hash: "b", inputs: [stream(0n)], outputs: [stream(30_000_000n)] }, 1, opts),
      ...classifyTx({ hash: "c", inputs: [stream(30_000_000n)], outputs: [io(RECIPIENT, 20_000_000n)] }, 2, opts),
    ];
    const pkhOf = (a: string) => (a === SENDER ? PKH_S : a === RECIPIENT ? PKH_R : "");
    const employer = summarize(events, pkhOf, PKH_S);
    expect(employer).toMatchObject({
      created: 1,
      committed: 100_000_000n,
      feesPaid: 1_000_000n,
      paidToWorkers: 50_000_000n,
      refunded: 50_000_000n,
      depositsBack: 3_000_000n,
      closed: 1,
    });
    expect(summarize(events, pkhOf, PKH_R)).toMatchObject({ received: 50_000_000n, claims: 1 });
  });
});
