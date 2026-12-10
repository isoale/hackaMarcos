use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to deploy and update it (from the project root):
//
//   just -f off-chain/Justfile settings-init   # launch it (unpaused, default fee)
//   just -f off-chain/Justfile pause           # set pause_protocol = true
//   just -f off-chain/Justfile unpause         # set pause_protocol = false
//   just -f off-chain/Justfile set-fee <bps>   # change the creation fee
//
// Caudal streams are bound to that deployment's settings NFT through the
// `stream` validator's parameters.

/// Caudal's governable configuration.
///
/// - `pause_protocol`: while `True`, no stream can be created. Claim and Cancel
///   never read Settings, so they keep working.
///   Cancel keeps working (see spec/caudal.md, "Pause").
/// - `fee_bps`: protocol fee, in basis points of `total`, charged once when a
///   stream is created. The `stream` validator refuses any value outside
///   `[0, max_fee_bps]` (a validator parameter), so governance can never set a
///   confiscatory fee.
pub type CaudalConfig {
  pause_protocol: Bool,
  fee_bps: Int,
}

/// The protocol-wide settings stored in the contracts-library Settings UTxO
/// (its datum's `current` field). The library's `settings_typed` validator
/// only accepts values shaped `Constr(0, [_])`, a single-field record, so the
/// config is wrapped in one field.
pub type ProtocolSettings {
  config: CaudalConfig,
}

/// Read the settings from the transaction's reference input that holds the
/// settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> CaudalConfig {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.config
}
