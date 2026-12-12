import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  type PartEntry,
  output,
  type PubKeyAddress,
  referenceInput,
  resolveScriptHash,
  type ScriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2b";

import {
  type ChainProviderLike,
  findSettingsUtxo,
  getStreamValidator,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { chainTime, decodeSettings } from "./settings.js";

// Caudal off-chain: create, list, claim and cancel payment streams.
// Mirrors on-chain/validators/caudal.ak; read spec/caudal.md first.
// No Node-only dependencies: safe for a browser frontend.

/** One stream's on-chain state, decoded. Times are POSIX ms. */
export type StreamDatum = {
  sender: string;
  recipient: string;
  /** "" for ADA. */
  assetPolicy: string;
  /** Hex asset name; "" for ADA. */
  assetName: string;
  total: bigint;
  start: number;
  end: number;
  withdrawn: bigint;
  /** Lovelace kept for min-ADA, returned to the sender on Cancel. */
  deposit: bigint;
};

/** A live stream: its UTxO, its id (NFT asset name) and decoded datum. */
export type Stream = {
  id: string;
  utxo: UTxO;
  datum: StreamDatum;
};

/** Fixed per-deployment parameters of the `stream` validator. */
export type CaudalParams = {
  settings: SettingsRef;
  /** Bech32 address that receives creation fees. */
  treasury: string;
  /** Hard cap on the Settings fee, in basis points. */
  maxFeeBps: number;
  /** Minimum lovelace deposit per stream. */
  minDeposit: bigint;
};

export const BPS_DENOMINATOR = 10_000n;

/** How long Claim/Cancel transactions stay valid. */
export const TX_TTL_MS = 120_000;

/** Lovelace to put in a plain payment output when the amount is below min-ADA. */
const MIN_PLAIN_OUTPUT = 1_000_000n;
/** A payout carrying the stream-id tag (inline datum) needs a bit more ADA. */
const MIN_TAGGED_OUTPUT = 1_500_000n;

/** The inline datum that tags a payout with its stream (on-chain I13/I16). */
const streamTag = (id: string) => ({ type: "inline" as const, data: { type: "Mesh" as const, content: id } });

// ------------------------------- pure helpers ---------------------------------

/** Mirror of on-chain `accrued`: floor(total * (now-start)/(end-start)), clamped. */
export function accrued(total: bigint, start: number, end: number, now: number): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

/** Mirror of on-chain `creation_fee`. */
export function creationFee(total: bigint, feeBps: number): bigint {
  // Rounded up, like on-chain: a positive stream always pays when bps > 0.
  return (total * BigInt(feeBps) + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
}

/** Mirror of on-chain `stream_token_name`: blake2b_256(tx_id ++ u16be(index)). */
export function streamTokenName(seed: { txHash: string; outputIndex: number }): string {
  if (!Number.isInteger(seed.outputIndex) || seed.outputIndex < 0 || seed.outputIndex > 0xffff) {
    throw new Error("seed output index must fit in 2 bytes");
  }
  const id = hexToBytes(seed.txHash);
  const bytes = new Uint8Array(id.length + 2);
  bytes.set(id);
  bytes[id.length] = seed.outputIndex >> 8;
  bytes[id.length + 1] = seed.outputIndex & 0xff;
  return bytesToHex(blake2b(bytes, { dkLen: 32 }));
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) throw new Error(`not hex: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The Mesh asset unit of the streamed asset. */
export function assetUnit(d: Pick<StreamDatum, "assetPolicy" | "assetName">): string {
  return d.assetPolicy === "" ? "lovelace" : d.assetPolicy + d.assetName;
}

/** A bech32 address as Plutus `Address` data (Mesh format). */
export function addressToData(bech32: string): Data {
  const a = deserializeAddress(bech32);
  const payment = a.pubKeyHash
    ? mConStr0([a.pubKeyHash])
    : a.scriptHash
      ? mConStr1([a.scriptHash])
      : null;
  if (payment === null) throw new Error(`address has no payment credential: ${bech32}`);
  const stake = a.stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([a.stakeCredentialHash])])])
    : a.stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([a.stakeScriptCredentialHash])])])
      : mConStr1([]);
  return mConStr0([payment, stake]);
}

/** A new stream's datum as Plutus data (Mesh format). */
export function streamDatumData(d: StreamDatum): Data {
  return mConStr0([
    addressToData(d.sender),
    addressToData(d.recipient),
    d.assetPolicy,
    d.assetName,
    d.total,
    BigInt(d.start),
    BigInt(d.end),
    d.withdrawn,
    d.deposit,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function int(v: PlutusJson | undefined): bigint {
  if (v?.int === undefined) throw new Error("stream datum: expected an int");
  return BigInt(v.int);
}

function bytes(v: PlutusJson | undefined): string {
  if (v?.bytes === undefined) throw new Error("stream datum: expected bytes");
  return v.bytes;
}

/** Decode a stream UTxO's inline datum: CBOR hex, or already-decoded Plutus JSON. */
export function decodeStreamDatum(datum: string | object, networkId: number): StreamDatum {
  const json =
    typeof datum === "string" ? deserializeDatum<PlutusJson>(datum) : (datum as PlutusJson);
  const f = json.fields ?? [];
  if (Number(json.constructor) !== 0 || f.length !== 9) {
    throw new Error("not a Caudal stream datum");
  }
  return {
    sender: serializeAddressObj(f[0] as unknown as PubKeyAddress | ScriptAddress, networkId),
    recipient: serializeAddressObj(f[1] as unknown as PubKeyAddress | ScriptAddress, networkId),
    assetPolicy: bytes(f[2]),
    assetName: bytes(f[3]),
    total: int(f[4]),
    start: Number(int(f[5])),
    end: Number(int(f[6])),
    withdrawn: int(f[7]),
    deposit: int(f[8]),
  };
}

/**
 * The datum after a claim: the input's datum, untouched, with only `withdrawn`
 * replaced. Built from the decoded JSON rather than re-encoded from bech32, so
 * every other field is carried over exactly as it is on chain (I2).
 */
function withWithdrawn(datumCbor: string, withdrawn: bigint): object {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = [...(json.fields ?? [])];
  fields[7] = { int: withdrawn } as unknown as PlutusJson;
  return { ...json, constructor: 0, fields };
}

/** Lovelace + assets of a UTxO, keyed by unit. */
function valueOf(utxo: UTxO): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const { unit, quantity } of utxo.output.amount) {
    out[unit] = (out[unit] ?? 0n) + BigInt(quantity);
  }
  return out;
}

// ---------------------------------- contract ----------------------------------

export type CaudalContractInput = {
  provider: ChainProviderLike;
  network: NetworkInput;
  /** The connected wallet: pays fees, signs, and receives change. */
  wallet: TxWallet;
  params: CaudalParams;
};

export class CaudalContract {
  readonly params: CaudalParams;
  /** The parameterised `stream` script (spend + mint). */
  readonly scriptCode: string;
  /** Script hash = stream NFT policy id. */
  readonly policyId: string;
  /** The stream script's address (no stake credential). */
  readonly scriptAddress: string;

  private readonly provider: ChainProviderLike;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: CaudalContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.params = input.params;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.scriptCode = caudalScript(input.params);
    this.policyId = resolveScriptHash(this.scriptCode, LANGUAGE_VERSION);
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCode,
      version: LANGUAGE_VERSION,
    });
    this.networkId = this.scriptAddress.startsWith("addr_test") ? 0 : 1;
  }

  private get script() {
    return { code: this.scriptCode, version: LANGUAGE_VERSION };
  }

  /** The Settings UTxO and its decoded config. */
  async settings() {
    const utxo = await findSettingsUtxo(this.provider, this.params.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.params.settings.address}. Launch it first.`,
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!).state };
  }

  /** Every live stream at the script address (UTxOs holding a stream NFT). */
  async listStreams(): Promise<Stream[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress);
    const streams: Stream[] = [];
    for (const utxo of utxos) {
      const nft = utxo.output.amount.find(
        (a) => a.unit.startsWith(this.policyId) && a.quantity === "1",
      );
      if (!nft || !utxo.output.plutusData) continue;
      try {
        streams.push({
          id: nft.unit.slice(this.policyId.length),
          utxo,
          datum: decodeStreamDatum(utxo.output.plutusData, this.networkId),
        });
      } catch {
        // Not decodable: cannot be a genuine stream (the NFT is only minted
        // next to a valid datum). Skip it.
      }
    }
    return streams.sort((a, b) => a.datum.start - b.datum.start);
  }

  /** One stream by id (its NFT asset name), or undefined. */
  async getStream(id: string): Promise<Stream | undefined> {
    return (await this.listStreams()).find((s) => s.id === id);
  }

  /**
   * Build the transaction that creates a stream from the connected wallet
   * (the sender) to `recipient`. Pays the creation fee to the treasury.
   * Returns the built, UNSIGNED transaction and the new stream's id.
   */
  async createStream(args: {
    recipient: string;
    total: bigint;
    start: number;
    end: number;
    /** Omit for ADA. */
    asset?: { policy: string; name: string };
    deposit?: bigint;
  }): Promise<{ built: BuiltTx; id: string }> {
    if (args.total <= 0n) throw new Error("total must be positive");
    if (!(args.start < args.end)) throw new Error("end must be after start");
    const deposit = args.deposit ?? this.params.minDeposit;
    if (deposit < this.params.minDeposit) {
      throw new Error(`deposit must be at least ${this.params.minDeposit} lovelace`);
    }

    const config = await this.settings();
    if (config.paused) throw new Error("Caudal is paused: new streams are disabled.");
    if (config.feeBps < 0 || config.feeBps > this.params.maxFeeBps) {
      throw new Error(`Settings fee ${config.feeBps} bps is above the cap; creation is disabled.`);
    }

    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    // I17: both parties must be key addresses (no script, no Caudal itself).
    for (const [who, addr] of [
      ["sender", changeAddress],
      ["recipient", args.recipient],
    ] as const) {
      if (!deserializeAddress(addr).pubKeyHash) {
        throw new Error(`The ${who} must be a regular wallet address (not a script).`);
      }
    }
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const id = streamTokenName(seed);
    const nftUnit = this.policyId + id;

    const datum: StreamDatum = {
      sender: changeAddress,
      recipient: args.recipient,
      assetPolicy: args.asset?.policy ?? "",
      assetName: args.asset?.name ?? "",
      total: args.total,
      start: args.start,
      end: args.end,
      withdrawn: 0n,
      deposit,
    };
    const unit = assetUnit(datum);
    const isAda = unit === "lovelace";

    const streamValue: Record<string, bigint> = isAda
      ? { lovelace: deposit + args.total, [nftUnit]: 1n }
      : { lovelace: deposit, [unit]: args.total, [nftUnit]: 1n };

    const fee = creationFee(args.total, config.feeBps);
    const parts: PartEntry[] = [
      spend.pubKey({ utxo: seed, label: "seed" }),
      mint.plutus({
        script: this.script,
        // Create { seed: OutputReference { transaction_id, output_index } }
        redeemer: { data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]) },
        assets: { [id]: 1n },
      }),
      output({
        address: this.scriptAddress,
        value: streamValue,
        datum: { type: "inline", data: streamDatumData(datum) },
        label: "stream",
      }),
      referenceInput({ utxo: config.utxo, label: "settings" }),
      // I18: the sender signs its own stream (required signer).
      guard.pubKey({ address: changeAddress }),
    ];
    if (fee > 0n) {
      parts.push(
        output({
          address: this.params.treasury,
          value: isAda
            ? { lovelace: fee > MIN_PLAIN_OUTPUT ? fee : MIN_PLAIN_OUTPUT }
            : { [unit]: fee },
          label: "fee",
        }),
      );
    }
    const built = await this.builder.build(parts, { payer: this.wallet });
    return { built, id };
  }

  /**
   * Build the Claim transaction: the connected wallet (the recipient) takes
   * everything accrued up to the chain's current time. Returns the built,
   * UNSIGNED transaction and the amount claimed.
   */
  async claim(stream: Stream, now?: number): Promise<{ built: BuiltTx; amount: bigint }> {
    const { datum, utxo } = stream;
    // `now` is the latest block's time: slot-aligned, so the validator's lower
    // bound is exactly `now` and the datum we write matches what it computes.
    const at = now ?? (await chainTime(this.provider));
    const newWithdrawn = accrued(datum.total, datum.start, datum.end, at);
    const amount = newWithdrawn - datum.withdrawn;
    if (amount <= 0n) throw new Error("Nothing to claim yet.");

    // Claim does not read Settings: it works while the protocol is paused.
    const unit = assetUnit(datum);

    if (newWithdrawn === datum.total) {
      // Final claim: the stream closes in this tx. NFT burned, the recipient
      // takes the rest (as change of the payer = recipient) and the sender
      // gets the deposit back.
      const parts: PartEntry[] = [
        spend.plutus({
          utxo,
          script: this.script,
          redeemer: { data: mConStr0([]) }, // Claim
          label: "stream",
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: mConStr1([]) }, // Close
          assets: { [stream.id]: -1n },
        }),
        output({
          address: datum.sender,
          value: { lovelace: datum.deposit },
          datum: streamTag(stream.id),
          label: "deposit",
        }),
        validity({ from: at, until: at + TX_TTL_MS }),
        guard.pubKey({ address: datum.recipient }),
      ];
      const built = await this.builder.build(parts, { payer: this.wallet });
      return { built, amount };
    }

    const value = valueOf(utxo);
    value[unit] = (value[unit] ?? 0n) - amount;
    if (value[unit] === 0n && unit !== "lovelace") delete value[unit];

    const parts = [
      spend.plutus({
        utxo,
        script: this.script,
        redeemer: { data: mConStr0([]) }, // Claim
        label: "stream",
      }),
      output({
        // The SAME full address (stake credential included).
        address: utxo.output.address,
        value,
        datum: {
          type: "inline",
          data: { type: "JSON", content: withWithdrawn(utxo.output.plutusData!, newWithdrawn) },
        },
        label: "continuation",
      }),
      validity({ from: at, until: at + TX_TTL_MS }),
      guard.pubKey({ address: datum.recipient }),
    ];
    const built = await this.builder.build(parts, { payer: this.wallet });
    return { built, amount };
  }

  /**
   * Build the Cancel transaction: the connected wallet (the sender) closes the
   * stream. The recipient gets everything accrued up to the tx's upper bound;
   * the sender gets the rest and the deposit (as change). Returns the built,
   * UNSIGNED transaction and the amount paid to the recipient.
   */
  async cancel(stream: Stream, now?: number): Promise<{ built: BuiltTx; toRecipient: bigint }> {
    const { datum, utxo } = stream;
    const at = now ?? (await chainTime(this.provider));
    const until = at + TX_TTL_MS;
    // The validator reads `now` from the upper bound, which Mesh places at or
    // before `until`; paying what has accrued by `until` always covers it.
    const owed = accrued(datum.total, datum.start, datum.end, until) - datum.withdrawn;
    const unit = assetUnit(datum);

    const parts: PartEntry[] = [
      spend.plutus({
        utxo,
        script: this.script,
        redeemer: { data: mConStr1([]) }, // Cancel
        label: "stream",
      }),
      mint.plutus({
        script: this.script,
        redeemer: { data: mConStr1([]) }, // Close
        assets: { [stream.id]: -1n },
      }),
      validity({ from: at, until }),
      guard.pubKey({ address: datum.sender }),
    ];
    if (owed > 0n) {
      parts.push(
        output({
          address: datum.recipient,
          value:
            unit === "lovelace"
              ? { lovelace: owed > MIN_TAGGED_OUTPUT ? owed : MIN_TAGGED_OUTPUT }
              : { [unit]: owed },
          datum: streamTag(stream.id),
          label: "payout",
        }),
      );
    }
    const built = await this.builder.build(parts, { payer: this.wallet });
    return { built, toRecipient: owed > 0n ? owed : 0n };
  }
}

/** Apply the deployment parameters to the bundled `stream` validator. */
export function caudalScript(params: CaudalParams): string {
  return applyParamsToScript(getStreamValidator(), [
    params.settings.policyId,
    params.settings.tokenName,
    addressToData(params.treasury),
    BigInt(params.maxFeeBps),
    params.minDeposit,
  ]);
}
