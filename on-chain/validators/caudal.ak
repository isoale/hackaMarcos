use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/fuzz
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id, add, from_asset,
  from_lovelace, lovelace_of, quantity_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization
use contracts_library/settings/types.{SettingsDatum}
use helpers.{
  attacker_pkh, key_address, mock_output_reference, mock_settings_input,
  recipient_address, recipient_pkh, sender_address, sender_pkh, stake_pkh,
  stream_address, stream_address_with_stake, test_settings_policy,
  test_settings_token_name, test_stream_hash, treasury_address, wallet_input,
  with_settings,
}
use protocol_settings

// Caudal — streaming payroll. See spec/caudal.md for the full specification
// and the list of invariants these checks enforce (I1..I16).
//
// One multi-purpose validator:
//   - `mint`: the stream NFT policy. Minting (Create) validates the whole new
//     stream: well-formed datum, exact value, protocol fee to the treasury,
//     protocol not paused. Every genuine stream UTxO therefore carries exactly
//     one NFT of this policy, and the NFT can only exist next to a valid datum.
//   - `spend`: Claim (recipient withdraws what has accrued) and Cancel (sender
//     closes the stream, paying the recipient what it is owed).
// Because both purposes live in one validator, the NFT policy id IS the spend
// script hash: a stream is "a UTxO at this script holding this script's NFT".

// ---------------------------------- TYPES -------------------------------------

/// State of one stream. Times are POSIX milliseconds. Amounts are in units of
/// the streamed asset (`asset_policy`, `asset_name`); ADA is `("", "")`.
pub type StreamDatum {
  /// Funds the stream; may Cancel it. Gets the remainder and the deposit back.
  sender: Address,
  /// Receives the stream; may Claim. Payouts on Cancel go to this address.
  recipient: Address,
  asset_policy: PolicyId,
  asset_name: AssetName,
  /// Amount streamed linearly over `[start, end]`.
  total: Int,
  start: Int,
  end: Int,
  /// Amount already claimed. Only ever increases (I1).
  withdrawn: Int,
  /// Lovelace kept in the UTxO so it always meets the ledger's min-ADA, even
  /// once everything has been claimed. Returned to the sender on Cancel.
  deposit: Int,
}

/// Redeemer of the stream NFT policy.
pub type MintAction {
  /// Create one stream. `seed` must be spent by the transaction; the NFT's
  /// name is derived from it, so every stream id is unique.
  Create { seed: OutputReference }
  /// Burn stream NFTs (only reachable together with a Cancel spend).
  Close
}

/// Redeemer of the stream UTxO.
pub type StreamAction {
  /// Recipient withdraws everything accrued so far.
  Claim
  /// Sender closes the stream: recipient gets what has accrued, sender the
  /// rest.
  Cancel
}

pub const bps_denominator = 10_000

// --------------------------------- PURE MATH ----------------------------------

/// The stream NFT's asset name for a given seed UTxO:
/// `blake2b_256(transaction_id ++ output_index as 2 big-endian bytes)`.
/// A plain byte concatenation (not CBOR) so any off-chain library derives the
/// same name. Output indexes are well below 65536 in practice; a larger one
/// fails `from_int_big_endian` and simply can't be used as a seed.
pub fn stream_token_name(seed: OutputReference) -> AssetName {
  blake2b_256(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 2),
    ),
  )
}

/// Amount accrued at time `now`: 0 before `start`, `total` from `end` on,
/// linear in between. Floored (integer division), so it never pays out more
/// than the exact real-valued accrual (I5), and it is non-decreasing in `now`.
/// Never divides by zero: when `start >= end`, every `now` hits one of the
/// first two branches.
pub fn accrued(total: Int, start: Int, end: Int, now: Int) -> Int {
  if now <= start {
    0
  } else if now >= end {
    total
  } else {
    total * ( now - start ) / ( end - start )
  }
}

/// Protocol fee charged at creation. Rounded UP, so any stream of a positive
/// total pays at least 1 unit whenever `fee_bps > 0` (no fee evasion by
/// splitting into many tiny streams).
pub fn creation_fee(total: Int, fee_bps: Int) -> Int {
  ( total * fee_bps + bps_denominator - 1 ) / bps_denominator
}

/// An address a real transaction can pay to and sign for: 28-byte payment
/// hash, and no stake credential or an inline 28-byte one. A malformed address
/// in a stream would make it impossible to close (I14).
pub fn well_formed_address(a: Address) -> Bool {
  let payment_ok = when a.payment_credential is {
    VerificationKey(h) -> bytearray.length(h) == 28
    Script(h) -> bytearray.length(h) == 28
  }
  payment_ok && when a.stake_credential is {
    None -> True
    Some(Inline(VerificationKey(h))) -> bytearray.length(h) == 28
    Some(Inline(Script(h))) -> bytearray.length(h) == 28
    Some(Pointer { .. }) -> False
  }
}

/// The exact value a stream UTxO holds when `remaining` of the streamed asset
/// is left in it.
pub fn stream_value(
  datum: StreamDatum,
  policy_id: PolicyId,
  token: AssetName,
  remaining: Int,
) -> Assets {
  from_lovelace(datum.deposit)
    |> add(datum.asset_policy, datum.asset_name, remaining)
    |> add(policy_id, token, 1)
}

// -------------------------------- VALIDATOR -----------------------------------

/// Parameters (fixed per deployment, part of the script hash):
/// - `settings_policy` / `settings_token_name`: the contracts-library Settings
///   instance that holds `pause_protocol` and `fee_bps`.
/// - `treasury`: where creation fees go.
/// - `max_fee_bps`: hard cap on the fee; a Settings value above it makes
///   Create fail, so governance can never raise the fee past it.
/// - `min_deposit`: minimum lovelace deposit, so a stream can always be fully
///   claimed without the continuing UTxO falling under the ledger's min-ADA.
validator stream(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  treasury: Address,
  max_fee_bps: Int,
  min_deposit: Int,
) {
  mint(redeemer: MintAction, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      Create { seed } -> {
        let config = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        validate_create(
          config.pause_protocol,
          config.fee_bps,
          treasury,
          max_fee_bps,
          min_deposit,
          seed,
          policy_id,
          tx,
        )
      }
      Close -> {
        // Burning only. The spend side (Cancel) decides when a stream closes.
        let minted = tokens(tx.mint, policy_id)
        !dict.is_empty(minted) && dict.foldl(
          minted,
          True,
          fn(_name, quantity, ok) { ok && quantity < 0 },
        )
      }
    }
  }

  spend(
    datum: Option<StreamDatum>,
    redeemer: StreamAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    let own_output = own_input.output
    expect Script(own_hash) = own_output.address.payment_credential

    // I8 — genuine stream: the UTxO holds exactly one NFT of this script's own
    // policy. A look-alike UTxO sent to the script address with a forged datum
    // has no NFT, so it can never be spent as a stream.
    expect [Pair(token, 1)] = tokens(own_output.value, own_hash)
      |> dict.to_pairs
    expect InlineDatum(_) = own_output.datum

    // I9 — one stream per transaction. Rules out double satisfaction: two
    // streams can never share one payout or one continuing output.
    expect [_] = list.filter(
      tx.inputs,
      fn(input) { input.output.address.payment_credential == Script(own_hash) },
    )

    when redeemer is {
      // Neither Claim nor Cancel reads Settings: pausing (or a broken Settings
      // UTxO) can stop new streams, never money that is already streaming.
      // The worker can always take what has accrued (spec: "Pause").
      Claim -> validate_claim(datum, own_output, own_hash, token, tx)
      Cancel -> validate_cancel(datum, own_hash, token, tx)
    }
  }

  else(_) {
    fail
  }
}

/// Create: mint exactly one stream NFT and lock a well-formed stream with it.
fn validate_create(
  paused: Bool,
  fee_bps: Int,
  treasury: Address,
  max_fee_bps: Int,
  min_deposit: Int,
  seed: OutputReference,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, mint, .. } = tx

  // I10 — no new stream while paused.
  expect !paused
  // I11 — the fee in Settings must lie within the hard cap.
  expect fee_bps >= 0 && fee_bps <= max_fee_bps

  // Uniqueness: the seed is spent, and the NFT name is derived from it.
  expect list.any(inputs, fn(input) { input.output_reference == seed })
  let token = stream_token_name(seed)

  // Exactly one token of this policy is minted, so exactly one stream (and one
  // fee payment) per transaction.
  expect [Pair(name, 1)] = tokens(mint, policy_id) |> dict.to_pairs
  expect name == token

  // The one output that holds the NFT is the new stream.
  expect [out] = list.filter(
    outputs,
    fn(output) { quantity_of(output.value, policy_id, token) > 0 },
  )
  // I15 — the stream lives at the bare script address (no stake credential),
  // so the app always finds it by address.
  expect out.address == Address(Script(policy_id), None)
  expect out.reference_script == None
  expect InlineDatum(raw) = out.datum
  expect datum: StreamDatum = raw

  // Well-formed stream.
  expect datum.withdrawn == 0
  expect datum.total > 0
  expect datum.start < datum.end
  expect datum.deposit >= min_deposit
  // I14 — sender and recipient can actually be paid and sign; the asset id
  // has valid lengths.
  expect well_formed_address(datum.sender)
  expect well_formed_address(datum.recipient)
  // I17 — both parties are key addresses (red-team R1, R2, R4). A script
  // party could make a Cancel payout unspendable (it may not accept the
  // stream-id tag), could authorize through a permissive withdraw-0 branch,
  // or could be this very script (never able to claim). Script parties
  // (multisig, DAO) are future work: see spec "Known limitations".
  expect VerificationKey(sender_key) = datum.sender.payment_credential
  expect VerificationKey(_) = datum.recipient.payment_credential
  // I18 — the sender signs its own stream (red-team R3): nobody can open a
  // stream that shows up as paid "by" someone else.
  expect list.has(tx.extra_signatories, sender_key)
  let policy_len = bytearray.length(datum.asset_policy)
  expect policy_len == 0 || policy_len == 28
  expect bytearray.length(datum.asset_name) <= 32
  // The streamed asset is never the stream NFT itself, and ADA is only ever
  // ("", "").
  expect datum.asset_policy != policy_id
  expect
    datum.asset_policy != ada_policy_id || datum.asset_name == ada_asset_name

  // I3 — exact value: deposit + total + NFT, nothing else.
  expect out.value == stream_value(datum, policy_id, token, datum.total)

  // I12 — the protocol fee reaches the treasury.
  let fee = creation_fee(datum.total, fee_bps)
  fee == 0 || list.any(
    outputs,
    fn(output) {
      output.address == treasury && quantity_of(
        output.value,
        datum.asset_policy,
        datum.asset_name,
      ) >= fee
    },
  )
}

/// Claim: the recipient takes `accrued(now) - withdrawn`. While something is
/// still left to flow, the stream continues with exactly that much less and
/// `withdrawn` updated. The claim that takes the last of the total closes the
/// stream instead: the NFT is burned and the deposit goes back to the sender,
/// so a finished stream never needs a second transaction (and a continuation
/// holding only the deposit can never fall under the ledger's min-ADA).
fn validate_claim(
  datum: StreamDatum,
  own_output: Output,
  own_hash: PolicyId,
  token: AssetName,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        outputs,
        mint,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx

  // I4 — only the recipient may claim (key signature or script via withdraw-0).
  expect
    authorization.is_authorized(
      datum.recipient.payment_credential,
      extra_signatories,
      withdrawals,
    )

  // I6 — "now" is the finite lower bound of the validity range. The ledger
  // rejects a tx before its lower bound, so it never runs ahead of real time.
  expect Finite(now) = validity_range.lower_bound.bound_type
  let new_withdrawn = accrued(datum.total, datum.start, datum.end, now)
  let delta = new_withdrawn - datum.withdrawn
  // I1 — withdrawn strictly increases; nothing to claim means no tx.
  expect delta > 0

  if new_withdrawn == datum.total {
    // I13 — final claim closes the stream: the NFT is burned...
    expect [Pair(name, -1)] = tokens(mint, own_hash) |> dict.to_pairs
    expect name == token
    // ...and the sender gets the deposit back, in an output tagged with this
    // stream's id (I13). I9 rules out sharing it with another Caudal stream;
    // the tag rules out sharing it with any other contract.
    let tag: Data = token
    list.any(
      outputs,
      fn(output) {
        output.address == datum.sender && output.datum == InlineDatum(tag) && lovelace_of(
          output.value,
        ) >= datum.deposit
      },
    )
  } else {
    validate_continuation(
      datum,
      own_output,
      own_hash,
      token,
      outputs,
      mint,
      new_withdrawn,
      delta,
    )
  }
}

/// I2/I3/I5/I7 for a Claim that leaves something still to flow.
fn validate_continuation(
  datum: StreamDatum,
  own_output: Output,
  own_hash: PolicyId,
  token: AssetName,
  outputs: List<Output>,
  mint: Assets,
  new_withdrawn: Int,
  delta: Int,
) -> Bool {
  // The stream NFT is neither minted nor burned on a partial Claim.
  expect dict.is_empty(tokens(mint, own_hash))

  // I2/I7 — exactly one continuing output (the one holding the NFT), at the
  // SAME full address (payment and stake credential), with the datum carried
  // over and only `withdrawn` updated.
  expect [cont] = list.filter(
    outputs,
    fn(output) { quantity_of(output.value, own_hash, token) > 0 },
  )
  expect cont.address == own_output.address
  expect cont.reference_script == None
  let new_datum: Data = StreamDatum { ..datum, withdrawn: new_withdrawn }
  expect cont.datum == InlineDatum(new_datum)

  // I3/I5 — exact conservation: the continuation holds the input minus exactly
  // `delta` of the streamed asset. No more leaves, no junk gets in.
  cont.value == add(
    own_output.value,
    datum.asset_policy,
    datum.asset_name,
    -delta,
  )
}

/// Cancel: the sender closes the stream. The recipient must receive everything
/// accrued and not yet withdrawn; the NFT is burned; the sender takes the rest.
fn validate_cancel(
  datum: StreamDatum,
  own_hash: PolicyId,
  token: AssetName,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        outputs,
        mint,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx

  // I4 — only the sender may cancel.
  expect
    authorization.is_authorized(
      datum.sender.payment_credential,
      extra_signatories,
      withdrawals,
    )

  // I6 — for Cancel, "now" is the finite UPPER bound. The ledger rejects a tx
  // after its upper bound, so this is never earlier than real time: a sender
  // cannot backdate the cancellation to pay the recipient less.
  expect Finite(now) = validity_range.upper_bound.bound_type
  let owed = accrued(datum.total, datum.start, datum.end, now) - datum.withdrawn

  // The NFT is burned: the stream ends here.
  expect [Pair(name, -1)] = tokens(mint, own_hash) |> dict.to_pairs
  expect name == token

  // The recipient gets what it is owed, in an output tagged with this
  // stream's id, so no other contract can count the same payment (I16).
  let tag: Data = token
  owed <= 0 || list.any(
    outputs,
    fn(output) {
      output.address == datum.recipient && output.datum == InlineDatum(tag) && quantity_of(
        output.value,
        datum.asset_policy,
        datum.asset_name,
      ) >= owed
    },
  )
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Fixture: a 1,000 ADA stream from 1_000_000 ms to 2_000_000 ms, 2 ADA deposit,
// 30 bps fee (cap 100 bps), minimum deposit 2 ADA.

const max_fee = 100

const fee_bps = 30

const min_dep = 2_000_000

const seed_ref = mock_output_reference(5)

fn token() -> AssetName {
  stream_token_name(seed_ref)
}

fn base_datum() -> StreamDatum {
  StreamDatum {
    sender: sender_address(),
    recipient: recipient_address(),
    asset_policy: ada_policy_id,
    asset_name: ada_asset_name,
    total: 1_000_000_000,
    start: 1_000_000,
    end: 2_000_000,
    withdrawn: 0,
    deposit: 2_000_000,
  }
}

fn stream_utxo(datum: StreamDatum) -> Output {
  Output {
    address: stream_address(),
    value: stream_value(
      datum,
      test_stream_hash,
      token(),
      datum.total - datum.withdrawn,
    ),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn stream_input(datum: StreamDatum) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: stream_utxo(datum),
  }
}

fn pay(addr: Address, lovelace: Int) -> Output {
  Output {
    address: addr,
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A payout tagged with the stream id, as Cancel and the final claim require.
fn pay_tagged(addr: Address, lovelace: Int) -> Output {
  let tag: Data = token()
  Output { ..pay(addr, lovelace), datum: InlineDatum(tag) }
}

fn run_mint(redeemer: MintAction, tx: Transaction) -> Bool {
  stream.mint(
    test_settings_policy,
    test_settings_token_name,
    treasury_address(),
    max_fee,
    min_dep,
    redeemer,
    test_stream_hash,
    tx,
  )
}

fn run_spend(
  datum: StreamDatum,
  redeemer: StreamAction,
  tx: Transaction,
) -> Bool {
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    treasury_address(),
    max_fee,
    min_dep,
    Some(datum),
    redeemer,
    mock_output_reference(0),
    tx,
  )
}

// --- Create -------------------------------------------------------------------

fn create_tx(datum: StreamDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(5, sender_address(), 2_000_000_000)],
    extra_signatories: [sender_pkh],
    mint: from_asset(test_stream_hash, token(), 1),
    outputs: [
      stream_utxo(datum),
      pay(treasury_address(), creation_fee(datum.total, fee_bps)),
    ],
  }
    |> with_settings(False, fee_bps)
}

test create_ok() {
  run_mint(Create { seed: seed_ref }, create_tx(base_datum()))
}

test create_token_stream_ok() {
  let usd = #"55555555555555555555555555555555555555555555555555555555"
  let datum = StreamDatum {
    ..base_datum(),
    asset_policy: usd,
    asset_name: "USDM",
  }
  let fee = creation_fee(datum.total, fee_bps)
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [
      stream_utxo(datum),
      Output {
        ..pay(treasury_address(), 1_500_000),
        value: from_lovelace(1_500_000) |> add(usd, "USDM", fee),
      },
    ],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_when_paused() fail {
  run_mint(
    Create { seed: seed_ref },
    create_tx(base_datum()) |> with_settings(True, fee_bps),
  )
}

test create_fails_without_settings() fail {
  run_mint(
    Create { seed: seed_ref },
    Transaction { ..create_tx(base_datum()), reference_inputs: [] },
  )
}

test create_fails_when_fee_above_cap() fail {
  // Governance sets a 50% fee: creation is refused, whatever the treasury gets.
  let datum = base_datum()
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [stream_utxo(datum), pay(treasury_address(), 500_000_000)],
  }
    |> with_settings(False, 5_000)
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_without_seed() fail {
  let tx = Transaction {
    ..create_tx(base_datum()),
    inputs: [wallet_input(6, sender_address(), 2_000_000_000)],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_with_wrong_token_name() fail {
  let tx = Transaction {
    ..create_tx(base_datum()),
    mint: from_asset(test_stream_hash, "free-money", 1),
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_minting_two_tokens() fail {
  let tx = Transaction {
    ..create_tx(base_datum()),
    mint: from_asset(test_stream_hash, token(), 2),
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_with_withdrawn_preset() fail {
  // A stream "already withdrawn" would let the sender pay less than `total`.
  let datum = StreamDatum { ..base_datum(), withdrawn: 1 }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test create_fails_when_end_not_after_start() fail {
  let datum = StreamDatum { ..base_datum(), start: 2_000_000, end: 2_000_000 }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test create_fails_when_underfunded() fail {
  // The datum promises 1,000 ADA but the UTxO only holds 500.
  let datum = base_datum()
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [
      Output {
        ..stream_utxo(datum),
        value: stream_value(datum, test_stream_hash, token(), 500_000_000),
      },
      pay(treasury_address(), creation_fee(datum.total, fee_bps)),
    ],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_when_fee_underpaid() fail {
  let datum = base_datum()
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [stream_utxo(datum), pay(treasury_address(), 2_999_999)],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_when_output_not_at_script() fail {
  let datum = base_datum()
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [
      Output { ..stream_utxo(datum), address: key_address(attacker_pkh) },
      pay(treasury_address(), creation_fee(datum.total, fee_bps)),
    ],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

test create_fails_when_deposit_too_small() fail {
  let datum = StreamDatum { ..base_datum(), deposit: 1_000_000 }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

// --- Claim --------------------------------------------------------------------

/// A claim at `now` of `withdrawn_to` (the new `withdrawn`), signed by `signer`.
fn claim_tx(
  datum: StreamDatum,
  now: Int,
  withdrawn_to: Int,
  signer: ByteArray,
) -> Transaction {
  let delta = withdrawn_to - datum.withdrawn
  Transaction {
    ..placeholder,
    inputs: [stream_input(datum)],
    outputs: [
      stream_utxo(StreamDatum { ..datum, withdrawn: withdrawn_to }),
      pay(recipient_address(), delta),
    ],
    validity_range: interval.between(now, now + 60_000),
    extra_signatories: [signer],
  }
    |> with_settings(False, fee_bps)
}

test claim_midway_ok() {
  // Halfway through: exactly half of the total has accrued.
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
  )
}

test claim_second_time_ok() {
  let datum = StreamDatum { ..base_datum(), withdrawn: 500_000_000 }
  run_spend(
    datum,
    Claim,
    claim_tx(datum, 1_750_000, 750_000_000, recipient_pkh),
  )
}

/// The claim that takes the last of the total: NFT burned, deposit to sender.
fn final_claim_tx(
  datum: StreamDatum,
  now: Int,
  to_sender: Int,
  burn: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [stream_input(datum)],
    outputs: [
      pay(recipient_address(), datum.total - datum.withdrawn),
      pay_tagged(sender_address(), to_sender),
    ],
    mint: from_asset(test_stream_hash, token(), burn),
    validity_range: interval.between(now, now + 60_000),
    extra_signatories: [recipient_pkh],
  }
    |> with_settings(False, fee_bps)
}

test claim_final_closes_stream() {
  // After `end` the recipient takes exactly what is left and the stream
  // closes in the same tx: NFT burned, deposit back to the sender.
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  run_spend(datum, Claim, final_claim_tx(datum, 9_000_000, datum.deposit, -1))
}

test claim_final_whole_stream_at_once() {
  run_spend(
    base_datum(),
    Claim,
    final_claim_tx(base_datum(), 2_000_000, 2_000_000, -1),
  )
}

test claim_final_fails_without_burning_nft() fail {
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  run_spend(datum, Claim, final_claim_tx(datum, 9_000_000, datum.deposit, 0))
}

test claim_final_fails_when_deposit_kept() fail {
  // The recipient may not pocket the sender's deposit.
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  run_spend(
    datum,
    Claim,
    final_claim_tx(datum, 9_000_000, datum.deposit - 1, -1),
  )
}

test claim_final_fails_with_continuation() fail {
  // The old shape (deposit-only continuation, no burn) is no longer valid.
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  run_spend(
    datum,
    Claim,
    claim_tx(datum, 9_000_000, 1_000_000_000, recipient_pkh),
  )
}

test claim_partial_fails_when_burning() fail {
  let tx = claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh)
  run_spend(
    base_datum(),
    Claim,
    Transaction { ..tx, mint: from_asset(test_stream_hash, token(), -1) },
  )
}

test claim_rounds_down() {
  // 1 ms into a 1,000,000 ms stream of 1,000 ADA: 1,000 lovelace accrued.
  // With 7 lovelace over 3 ms, 1 ms in: floor(7/3) = 2, never 3.
  let datum = StreamDatum { ..base_datum(), total: 7, start: 0, end: 3 }
  and {
    accrued(1_000_000_000, 1_000_000, 2_000_000, 1_000_001) == 1_000,
    accrued(7, 0, 3, 1) == 2,
    run_spend(datum, Claim, claim_tx(datum, 1, 2, recipient_pkh)),
  }
}

test claim_fails_when_rounding_up() fail {
  let datum = StreamDatum { ..base_datum(), total: 7, start: 0, end: 3 }
  run_spend(datum, Claim, claim_tx(datum, 1, 3, recipient_pkh))
}

test claim_fails_taking_more_than_accrued() fail {
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 500_000_001, recipient_pkh),
  )
}

test claim_fails_before_start() fail {
  // Nothing has accrued: delta would be 0.
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 900_000, 0, recipient_pkh),
  )
}

test claim_fails_when_claiming_the_future() fail {
  // The recipient cannot "pretend" it is later: the datum update claims the
  // full total but the tx lower bound is still midway.
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 1_000_000_000, recipient_pkh),
  )
}

test claim_fails_by_third_party() fail {
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 500_000_000, attacker_pkh),
  )
}

test claim_fails_by_sender() fail {
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 500_000_000, sender_pkh),
  )
}

test claim_fails_twice_at_same_time() fail {
  // Double claim: everything accrued at 1_500_000 was already withdrawn.
  let datum = StreamDatum { ..base_datum(), withdrawn: 500_000_000 }
  run_spend(
    datum,
    Claim,
    claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh),
  )
}

test claim_works_while_paused() {
  // Pausing stops new streams, never wages already streaming (audit M1).
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh)
      |> with_settings(True, fee_bps),
  )
}

test claim_fails_with_infinite_lower_bound() fail {
  let tx = Transaction {
    ..claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
    validity_range: interval.before(1_600_000),
  }
  run_spend(base_datum(), Claim, tx)
}

test claim_fails_without_continuing_output() fail {
  // Take the whole UTxO midway.
  let tx = Transaction {
    ..claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
    outputs: [pay(recipient_address(), 1_002_000_000)],
  }
  run_spend(base_datum(), Claim, tx)
}

test claim_fails_when_continuation_changes_stake_credential() fail {
  // Same payment credential, attacker's stake key: the classic "twin" output.
  let datum = base_datum()
  let next = StreamDatum { ..datum, withdrawn: 500_000_000 }
  let tx = Transaction {
    ..claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh),
    outputs: [
      Output {
        ..stream_utxo(next),
        address: stream_address_with_stake(stake_pkh),
      },
      pay(recipient_address(), 500_000_000),
    ],
  }
  run_spend(datum, Claim, tx)
}

test claim_fails_when_datum_is_tampered() fail {
  // The recipient tries to move `end` earlier to speed up the stream.
  let datum = base_datum()
  let honest = stream_utxo(StreamDatum { ..datum, withdrawn: 500_000_000 })
  let tampered: Data = StreamDatum {
    ..datum,
    withdrawn: 500_000_000,
    end: 1_600_000,
  }
  let tx = Transaction {
    ..claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh),
    outputs: [
      Output { ..honest, datum: InlineDatum(tampered) },
      pay(recipient_address(), 500_000_000),
    ],
  }
  run_spend(datum, Claim, tx)
}

test claim_fails_when_junk_token_is_added() fail {
  // Exact value: nothing can be pushed into the stream UTxO.
  let datum = base_datum()
  let next = stream_utxo(StreamDatum { ..datum, withdrawn: 500_000_000 })
  let tx = Transaction {
    ..claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh),
    outputs: [
      Output { ..next, value: next.value |> add(#"99", "junk", 1) },
      pay(recipient_address(), 500_000_000),
    ],
  }
  run_spend(datum, Claim, tx)
}

test claim_fails_with_two_streams_in_one_tx() fail {
  // Double satisfaction: two streams spent together.
  let datum = base_datum()
  let other = Input {
    output_reference: mock_output_reference(1),
    output: stream_utxo(datum),
  }
  let tx = claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh)
  run_spend(
    datum,
    Claim,
    Transaction { ..tx, inputs: [stream_input(datum), other] },
  )
}

test claim_fails_on_fake_utxo_without_nft() fail {
  // Someone sends ADA with a forged datum to the script address. Without the
  // stream NFT it is not a stream and cannot be claimed.
  let datum = base_datum()
  let fake = Input {
    output_reference: mock_output_reference(0),
    output: Output { ..stream_utxo(datum), value: from_lovelace(1_002_000_000) },
  }
  let tx = claim_tx(datum, 1_500_000, 500_000_000, recipient_pkh)
  run_spend(datum, Claim, Transaction { ..tx, inputs: [fake] })
}

test claim_fails_when_minting_stream_tokens() fail {
  let tx = Transaction {
    ..claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
    mint: from_asset(test_stream_hash, "extra", 1),
  }
  run_spend(base_datum(), Claim, tx)
}

// --- Cancel -------------------------------------------------------------------

/// A cancel valid in `[lower, upper]`, paying `to_recipient` and the rest to
/// the sender, signed by `signer`.
fn cancel_tx(
  datum: StreamDatum,
  lower: Int,
  upper: Int,
  to_recipient: Int,
  signer: ByteArray,
) -> Transaction {
  let locked = datum.deposit + datum.total - datum.withdrawn
  Transaction {
    ..placeholder,
    inputs: [stream_input(datum)],
    outputs: [
      pay_tagged(recipient_address(), to_recipient),
      pay(sender_address(), locked - to_recipient),
    ],
    mint: from_asset(test_stream_hash, token(), -1),
    validity_range: interval.between(lower, upper),
    extra_signatories: [signer],
  }
}

test cancel_midway_ok() {
  // Valid until 1_500_000: the recipient gets the 500 ADA accrued by then.
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh),
  )
}

test cancel_after_partial_claim_ok() {
  let datum = StreamDatum { ..base_datum(), withdrawn: 250_000_000 }
  run_spend(
    datum,
    Cancel,
    cancel_tx(datum, 1_400_000, 1_500_000, 250_000_000, sender_pkh),
  )
}

test cancel_before_start_refunds_everything() {
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 0, 900_000, 0, sender_pkh),
  )
}

test cancel_works_while_paused() {
  // No Settings reference at all, and paused Settings: Cancel does not care.
  and {
    run_spend(
      base_datum(),
      Cancel,
      cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh),
    ),
    run_spend(
      base_datum(),
      Cancel,
      cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh)
        |> with_settings(True, fee_bps),
    ),
  }
}

test cancel_mint_side_ok() {
  run_mint(
    Close,
    cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh),
  )
}

test cancel_fails_by_recipient() fail {
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, recipient_pkh),
  )
}

test cancel_fails_when_recipient_underpaid() fail {
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 1_400_000, 1_500_000, 499_999_999, sender_pkh),
  )
}

test cancel_fails_when_backdated() fail {
  // The sender pays only what had accrued at the LOWER bound (1_100_000) while
  // the tx is valid until 1_500_000: refused, Cancel uses the upper bound.
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 1_100_000, 1_500_000, 100_000_000, sender_pkh),
  )
}

test cancel_fails_with_infinite_upper_bound() fail {
  let tx = Transaction {
    ..cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh),
    validity_range: interval.after(1_400_000),
  }
  run_spend(base_datum(), Cancel, tx)
}

test cancel_fails_without_burning_nft() fail {
  let tx = Transaction {
    ..cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, sender_pkh),
    mint: assets.zero,
  }
  run_spend(base_datum(), Cancel, tx)
}

test close_fails_when_minting() fail {
  run_mint(
    Close,
    Transaction {
      ..placeholder,
      mint: from_asset(test_stream_hash, token(), 1),
    },
  )
}

// --- Math properties (spot checks) -------------------------------------------

test accrued_is_bounded_and_monotonic() {
  let total = 1_000_000_007
  let points = [
    0, 999_999, 1_000_000, 1_000_001, 1_333_333, 1_999_999, 2_000_000, 5_000_000,
  ]
  let values = list.map(
    points,
    fn(t) { accrued(total, 1_000_000, 2_000_000, t) },
  )
  and {
    list.all(values, fn(v) { v >= 0 && v <= total }),
    is_sorted(values),
    accrued(total, 1_000_000, 2_000_000, 2_000_000) == total,
  }
}

fn is_sorted(xs: List<Int>) -> Bool {
  when xs is {
    [a, b, ..rest] -> a <= b && is_sorted([b, ..rest])
    _ -> True
  }
}

test stream_token_name_is_stable() {
  // Cross-checked off-chain in off-chain/src/stream.test.ts (same seed).
  stream_token_name(mock_output_reference(5)) == #"611e3aae7d79620dfbd3ac59ecfde56276be1b281dcec05c85e80eed9251091d"
}

// --- Security audit (Dec 2026) -----------------------------------------------
// Findings of the independent audit, each with the test that reproduced it,
// now expecting the fixed behaviour. See spec/caudal.md §8.

// M1 — pausing must never freeze wages that already accrued.

test audit_m1_final_claim_works_while_paused() {
  let datum = base_datum()
  run_spend(
    datum,
    Claim,
    final_claim_tx(datum, 9_000_000, datum.deposit, -1)
      |> with_settings(True, fee_bps),
  )
}

pub type NotACaudalConfig {
  config: Int,
}

test audit_m1_malformed_settings_cannot_brick_claims() {
  // Governance writes a Settings value that is not a CaudalConfig. Claims do
  // not read Settings, so they keep working.
  let bad: Data = NotACaudalConfig { config: 42 }
  let settings = Input {
    ..mock_settings_input(False, fee_bps),
    output: Output {
      ..mock_settings_input(False, fee_bps).output,
      datum: InlineDatum(
        SettingsDatum { current: bad, next: None, next_apply: None },
      ),
    },
  }
  let tx = Transaction {
    ..claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
    reference_inputs: [settings],
  }
  run_spend(base_datum(), Claim, tx)
}

test audit_m1_claim_works_without_settings() {
  let tx = Transaction {
    ..claim_tx(base_datum(), 1_500_000, 500_000_000, recipient_pkh),
    reference_inputs: [],
  }
  run_spend(base_datum(), Claim, tx)
}

test audit_m1_cancel_still_works_while_paused() {
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 8_000_000, 9_000_000, 1_000_000_000, sender_pkh)
      |> with_settings(True, fee_bps),
  )
}

// B2 — malformed addresses in the datum (impossible to close).

test audit_b2_create_rejects_short_sender_hash() fail {
  let datum = StreamDatum { ..base_datum(), sender: key_address(#"aa") }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test audit_b2_create_rejects_short_recipient_hash() fail {
  let datum = StreamDatum { ..base_datum(), recipient: key_address(#"bb") }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test audit_b2_create_rejects_pointer_stake() fail {
  let datum = StreamDatum {
    ..base_datum(),
    recipient: Address {
      ..recipient_address(),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 0, certificate_index: 0 },
      ),
    },
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test audit_b2_create_rejects_bad_asset_policy() fail {
  let datum = StreamDatum {
    ..base_datum(),
    asset_policy: #"0102",
    asset_name: "X",
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test audit_b2_create_accepts_inline_stake() {
  let datum = StreamDatum {
    ..base_datum(),
    recipient: Address {
      ..recipient_address(),
      stake_credential: Some(Inline(VerificationKey(stake_pkh))),
    },
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

// B3 — payouts must carry the stream id (double satisfaction across
// protocols).

test audit_b3_cancel_rejects_untagged_payout() fail {
  let tx = cancel_tx(
    base_datum(),
    1_400_000,
    1_500_000,
    500_000_000,
    sender_pkh,
  )
  run_spend(
    base_datum(),
    Cancel,
    Transaction {
      ..tx,
      outputs: [
        pay(recipient_address(), 500_000_000),
        pay(sender_address(), 502_000_000),
      ],
    },
  )
}

test audit_b3_cancel_rejects_payout_tagged_for_another_stream() fail {
  let other: Data = #"00"
  let tx = cancel_tx(
    base_datum(),
    1_400_000,
    1_500_000,
    500_000_000,
    sender_pkh,
  )
  run_spend(
    base_datum(),
    Cancel,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..pay(recipient_address(), 500_000_000),
          datum: InlineDatum(other),
        },
      ],
    },
  )
}

test audit_b3_final_claim_rejects_untagged_deposit() fail {
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  let tx = final_claim_tx(datum, 9_000_000, datum.deposit, -1)
  run_spend(
    datum,
    Claim,
    Transaction {
      ..tx,
      outputs: [
        pay(recipient_address(), 1),
        pay(sender_address(), datum.deposit),
      ],
    },
  )
}

// B4 — the fee rounds up: no free tiny streams.

test audit_b4_fee_rounds_up() {
  and {
    creation_fee(333, 30) == 1,
    creation_fee(1, 1) == 1,
    creation_fee(1_000_000_000, 30) == 3_000_000,
    creation_fee(1_000_000_000, 0) == 0,
  }
}

test audit_b4_tiny_token_stream_must_pay_fee() fail {
  let usd = #"55555555555555555555555555555555555555555555555555555555"
  let datum = StreamDatum {
    ..base_datum(),
    asset_policy: usd,
    asset_name: "USDM",
    total: 333,
  }
  run_mint(
    Create { seed: seed_ref },
    Transaction { ..create_tx(datum), outputs: [stream_utxo(datum)] },
  )
}

// B5 — a stream at the script address plus a stake credential would be
// invisible to the app: refused.

test audit_b5_create_rejects_stream_with_stake_credential() fail {
  let datum = base_datum()
  let tx = Transaction {
    ..create_tx(datum),
    outputs: [
      Output {
        ..stream_utxo(datum),
        address: stream_address_with_stake(sender_pkh),
      },
      pay(treasury_address(), creation_fee(datum.total, fee_bps)),
    ],
  }
  run_mint(Create { seed: seed_ref }, tx)
}

// Positive controls kept from the audit.

test audit_ok_claim_backdated_lower_bound_is_harmless() {
  run_spend(
    base_datum(),
    Claim,
    claim_tx(base_datum(), 1_200_000, 200_000_000, recipient_pkh),
  )
}

test audit_ok_one_ms_stream() {
  let datum = StreamDatum { ..base_datum(), start: 0, end: 1, total: 1 }
  run_spend(datum, Claim, final_claim_tx(datum, 1, datum.deposit, -1))
}

test audit_ok_cannot_steal_deposit_via_final_claim() fail {
  let datum = StreamDatum { ..base_datum(), withdrawn: 999_999_999 }
  let tx = final_claim_tx(datum, 9_000_000, datum.deposit, -1)
  run_spend(
    datum,
    Claim,
    Transaction {
      ..tx,
      outputs: [pay_tagged(key_address(attacker_pkh), 1 + datum.deposit)],
    },
  )
}

test audit_ok_cancel_by_attacker_fails() fail {
  run_spend(
    base_datum(),
    Cancel,
    cancel_tx(base_datum(), 1_400_000, 1_500_000, 500_000_000, attacker_pkh),
  )
}

// --- Red-team 11-dic: R1–R4 ---------------------------------------------------
// R1/R2/R4: stream parties must be key addresses (I17). R3: the sender signs
// its own stream (I18). Each attack below was ACCEPTED before the fix.

const other_script = #"77777777777777777777777777777777777777777777777777777777"

test redteam_r3_create_fails_signed_by_someone_else() fail {
  // An attacker funds and signs a stream that claims to come from `sender`.
  run_mint(
    Create { seed: seed_ref },
    Transaction { ..create_tx(base_datum()), extra_signatories: [attacker_pkh] },
  )
}

test redteam_r3_create_fails_signed_only_by_recipient() fail {
  run_mint(
    Create { seed: seed_ref },
    Transaction {
      ..create_tx(base_datum()),
      extra_signatories: [recipient_pkh],
    },
  )
}

test redteam_r3_create_fails_without_signatures() fail {
  run_mint(
    Create { seed: seed_ref },
    Transaction { ..create_tx(base_datum()), extra_signatories: [] },
  )
}

test redteam_r1_r2_create_fails_with_script_recipient() fail {
  // R1: a script recipient may not accept the stream-id tag, locking a Cancel
  // payout. R2: its withdraw-0 branch may authorize anyone.
  let datum = StreamDatum {
    ..base_datum(),
    recipient: Address(Script(other_script), None),
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test redteam_r2_create_fails_with_script_sender() fail {
  let datum = StreamDatum {
    ..base_datum(),
    sender: Address(Script(other_script), None),
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test redteam_r4_create_fails_with_caudal_as_recipient() fail {
  // Caudal's own script can never authorize a claim: the stream would be dead.
  let datum = StreamDatum {
    ..base_datum(),
    recipient: Address(Script(test_stream_hash), None),
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test redteam_r4_create_fails_with_caudal_as_sender() fail {
  let datum = StreamDatum {
    ..base_datum(),
    sender: Address(Script(test_stream_hash), None),
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

test redteam_create_ok_key_recipient_with_script_stake() {
  // Only the payment part must be a key; a script stake credential is fine.
  let datum = StreamDatum {
    ..base_datum(),
    recipient: Address(
      VerificationKey(recipient_pkh),
      Some(Inline(Script(other_script))),
    ),
  }
  run_mint(Create { seed: seed_ref }, create_tx(datum))
}

// --- Properties (fuzz) --------------------------------------------------------
// Random streams: total up to 10^15 units, start up to ~63 years of ms,
// duration from 1 ms to ~1.3 years, `now` up to ~1.6 years either side.

fn stream_case() -> Fuzzer<(Int, Int, Int, Int)> {
  fuzz.tuple4(
    fuzz.int_between(1, 1_000_000_000_000_000),
    fuzz.int_between(0, 2_000_000_000_000),
    fuzz.int_between(1, 40_000_000_000),
    fuzz.int_between(-50_000_000_000, 50_000_000_000),
  )
}

test prop_accrued_is_between_zero_and_total(c via stream_case()) {
  let (total, start, dur, offset) = c
  let a = accrued(total, start, start + dur, start + offset)
  a >= 0 && a <= total
}

test prop_accrued_never_pays_more_than_exact_share(c via stream_case()) {
  // a <= total * elapsed / duration over the reals: a * dur <= total * elapsed.
  let (total, start, dur, offset) = c
  let a = accrued(total, start, start + dur, start + offset)
  if offset <= 0 {
    a == 0
  } else if offset >= dur {
    a == total
  } else {
    a * dur <= total * offset
  }
}

test prop_accrued_is_monotonic_in_time(
  c via fuzz.both(stream_case(), fuzz.int_between(0, 50_000_000_000)),
) {
  let ((total, start, dur, offset), later) = c
  let end = start + dur
  accrued(total, start, end, start + offset) <= accrued(
    total,
    start,
    end,
    start + offset + later,
  )
}

test prop_claim_then_cancel_conserves_the_total(
  c via fuzz.both(stream_case(), fuzz.int_between(0, 50_000_000_000)),
) {
  // Claim at t1, cancel at t2 >= t1: claimed + paid on cancel + refund == total,
  // and every part is non-negative.
  let ((total, start, dur, offset), later) = c
  let end = start + dur
  let claimed = accrued(total, start, end, start + offset)
  let owed = accrued(total, start, end, start + offset + later) - claimed
  let refund = total - claimed - owed
  claimed >= 0 && owed >= 0 && refund >= 0 && claimed + owed + refund == total
}

// Against the validator itself, at a random instant of the fixture stream.

test prop_claim_of_exact_accrual_is_accepted(
  now via fuzz.int_between(1_000_001, 1_999_999),
) {
  let d = base_datum()
  run_spend(
    d,
    Claim,
    claim_tx(d, now, accrued(d.total, d.start, d.end, now), recipient_pkh),
  )
}

test prop_claim_of_one_unit_more_is_rejected(
  now via fuzz.int_between(1_000_001, 1_999_999),
) fail {
  let d = base_datum()
  run_spend(
    d,
    Claim,
    claim_tx(d, now, accrued(d.total, d.start, d.end, now) + 1, recipient_pkh),
  )
}

test prop_cancel_paying_the_accrual_is_accepted(
  upper via fuzz.int_between(1_000_001, 1_999_999),
) {
  let d = base_datum()
  run_spend(
    d,
    Cancel,
    cancel_tx(
      d,
      upper - 1_000,
      upper,
      accrued(d.total, d.start, d.end, upper),
      sender_pkh,
    ),
  )
}

test prop_cancel_paying_one_unit_less_is_rejected(
  upper via fuzz.int_between(1_000_001, 1_999_999),
) fail {
  let d = base_datum()
  run_spend(
    d,
    Cancel,
    cancel_tx(
      d,
      upper - 1_000,
      upper,
      accrued(d.total, d.start, d.end, upper) - 1,
      sender_pkh,
    ),
  )
}

// --- Double satisfaction and several streams in one transaction ---------------

test doublesat_cancel_fails_with_two_streams_in_one_tx() fail {
  // Cancel two streams with a single payout: rejected (I9).
  let d = base_datum()
  let other = Input {
    output_reference: mock_output_reference(1),
    output: stream_utxo(d),
  }
  let tx = cancel_tx(d, 1_400_000, 1_500_000, 500_000_000, sender_pkh)
  run_spend(d, Cancel, Transaction { ..tx, inputs: [stream_input(d), other] })
}

test doublesat_claim_fails_next_to_a_look_alike_script_utxo() fail {
  // A fake UTxO at the script address (no NFT) spent alongside a real claim.
  let d = base_datum()
  let fake = Input {
    output_reference: mock_output_reference(7),
    output: pay(stream_address(), 50_000_000),
  }
  let tx = claim_tx(d, 1_500_000, 500_000_000, recipient_pkh)
  run_spend(d, Claim, Transaction { ..tx, inputs: [stream_input(d), fake] })
}

test doublesat_claim_and_cancel_of_two_streams_fail() fail {
  // Claim one stream while cancelling another in the same transaction.
  let d = base_datum()
  let second = Input {
    output_reference: mock_output_reference(1),
    output: stream_utxo(StreamDatum { ..d, withdrawn: 100_000_000 }),
  }
  let tx = claim_tx(d, 1_500_000, 500_000_000, recipient_pkh)
  run_spend(
    d,
    Claim,
    Transaction {
      ..tx,
      inputs: [stream_input(d), second],
      extra_signatories: [recipient_pkh, sender_pkh],
    },
  )
}

test doublesat_create_fails_minting_a_second_stream() fail {
  // Two stream NFTs in one Create: one fee payment cannot cover two streams.
  let tx = create_tx(base_datum())
  run_mint(
    Create { seed: seed_ref },
    Transaction {
      ..tx,
      mint: from_asset(test_stream_hash, token(), 1)
        |> add(test_stream_hash, "second", 1),
    },
  )
}

test doublesat_cancel_payout_cannot_be_the_senders_refund() fail {
  // The recipient's payout must be its own tagged output, not the sender's.
  let d = base_datum()
  let tx = cancel_tx(d, 1_400_000, 1_500_000, 500_000_000, sender_pkh)
  run_spend(
    d,
    Cancel,
    Transaction { ..tx, outputs: [pay(sender_address(), d.deposit + d.total)] },
  )
}
