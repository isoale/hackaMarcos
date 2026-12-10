//// Test fixtures shared by the validator tests. Nothing here is used by a
//// validator at run time.

use cardano/address.{Address, Inline, VerificationKey}
use cardano/assets.{add, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{CaudalConfig, ProtocolSettings}

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

/// Hash of the `stream` validator under test: its spend address's payment
/// credential and its minting policy id (one multi-purpose validator).
pub const test_stream_hash =
  #"22222222222222222222222222222222222222222222222222222222"

pub const sender_pkh =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const recipient_pkh =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const attacker_pkh =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const treasury_pkh =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const stake_pkh =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

/// A key address (no stake part).
pub fn key_address(pkh: ByteArray) -> Address {
  address.from_verification_key(pkh)
}

pub fn sender_address() -> Address {
  key_address(sender_pkh)
}

pub fn recipient_address() -> Address {
  key_address(recipient_pkh)
}

pub fn treasury_address() -> Address {
  key_address(treasury_pkh)
}

/// The stream script's address, with no stake credential.
pub fn stream_address() -> Address {
  address.from_script(test_stream_hash)
}

/// The stream script's address with a stake credential: same payment
/// credential, different full address.
pub fn stream_address_with_stake(pkh: ByteArray) -> Address {
  address.from_script(test_stream_hash)
    |> address.with_delegation_key(pkh)
}

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// A plain wallet input at `addr` holding `lovelace`.
pub fn wallet_input(index: Int, addr: Address, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(index),
    output: Output {
      address: addr,
      value: from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A minimal empty input at a dummy key address.
pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      address: address.from_verification_key(
        #"00000000000000000000000000000000000000000000000000000000",
      ),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The Settings UTxO as a reference input: the settings NFT plus ADA, with
/// `pause_protocol` and `fee_bps` as the current value.
pub fn mock_settings_input(pause_protocol: Bool, fee_bps: Int) -> Input {
  let current: Data =
    ProtocolSettings { config: CaudalConfig { pause_protocol, fee_bps } }
  Input {
    output_reference: mock_output_reference(99),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

/// A transaction carrying the Settings UTxO as a reference input.
pub fn with_settings(
  tx: Transaction,
  pause_protocol: Bool,
  fee_bps: Int,
) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [mock_settings_input(pause_protocol, fee_bps)],
  }
}

/// Unused-variable guard for the `Inline` / `VerificationKey` imports, which
/// some tests need to build stake credentials by hand.
pub fn inline_key(pkh: ByteArray) {
  Inline(VerificationKey(pkh))
}
