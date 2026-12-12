# Caudal — streaming payroll on Cardano

A sender locks an amount of one asset (ADA or a native token such as a
stablecoin) that **accrues linearly, millisecond by millisecond**, to a
recipient between `start` and `end`. The recipient claims whatever has accrued
whenever they want; the sender can cancel at any time, which pays the recipient
everything accrued up to that moment and returns the rest. A small protocol fee
is charged when a stream is created. A contracts-library **Settings** instance
holds the pause switch and the fee.

Validator: [`on-chain/validators/caudal.ak`](../on-chain/validators/caudal.ak)
(`stream`, one multi-purpose validator: `mint` + `spend`).
Settings shape: [`on-chain/lib/protocol_settings.ak`](../on-chain/lib/protocol_settings.ak).

## 1. Actors

| Actor | Can do |
|---|---|
| **Sender** (employer) | Create a stream; Cancel it at any time. |
| **Recipient** (worker) | Claim what has accrued. |
| **Governance** (Settings authority: a key today, a script such as a DAO tomorrow) | Pause/unpause the protocol; change the fee within the hard cap. |
| **Treasury** | Receives creation fees. Passive. |
| **Anyone else** | Nothing. In particular: cannot claim, cancel, or redirect funds. |

Sender and recipient are `Address`es. Authorization uses
`contracts_library/authorization.is_authorized` on the address's **payment
credential**: a key credential must sign the transaction; a script credential
must run in it as a withdraw-0. Today Create only accepts **key** addresses
(a payment key credential) for both parties (I17), and the sender must sign
the Create (I18); script parties (multisig, smart wallet, DAO) are future
work, see §7.

## 2. Assets

- **Streamed asset**: one `(policy, name)` per stream; ADA is `("", "")`.
- **Stream NFT**: policy = the `stream` validator's hash; name =
  `blake2b_256(tx_id ++ u16be(index))` of the `seed` UTxO, where `seed` is an `OutputReference` the creation
  transaction spends. Exactly one exists per live stream. It marks the UTxO as
  a genuine stream and is burned when the stream is cancelled.
- **Deposit**: lovelace kept in the stream UTxO so it always satisfies the
  ledger's min-ADA, even after everything has been claimed. Returned to the
  sender on Cancel. At least `min_deposit`.

## 3. Validator `stream`

### Parameters (fixed per deployment)

| Parameter | Meaning |
|---|---|
| `settings_policy`, `settings_token_name` | The Settings NFT to read `pause_protocol` / `fee_bps` from (reference input). |
| `treasury: Address` | Destination of creation fees. |
| `max_fee_bps: Int` | Hard cap. A Settings `fee_bps` outside `[0, max_fee_bps]` makes Create fail. |
| `min_deposit: Int` | Minimum lovelace deposit per stream. |

### Settings value (`current` of the contracts-library Settings datum)

```
ProtocolSettings { config: CaudalConfig { pause_protocol: Bool, fee_bps: Int } }
```

The library's `settings_typed` validator requires a single-field constructor,
hence the wrapper. Changes go through the library's propose → (delay) → apply
flow, so users get advance notice of any change.

### Datum (inline, on the stream UTxO)

```
StreamDatum {
  sender: Address, recipient: Address,
  asset_policy: PolicyId, asset_name: AssetName,
  total: Int,            -- amount streamed over [start, end]
  start: Int, end: Int,  -- POSIX ms
  withdrawn: Int,        -- already claimed
  deposit: Int,          -- lovelace for min-ADA, returned to sender
}
```

### Accrual

```
accrued(now) = 0                                    if now <= start
             = total                                if now >= end
             = floor(total * (now - start) / (end - start))   otherwise
```

Floor division rounds **down**: the recipient is never paid ahead of the exact
real-valued accrual, and the final claim (at or after `end`) is exactly
`total - withdrawn`, so nothing is ever lost to rounding. `accrued` is
non-decreasing in `now`, and it never divides by zero.

### Redeemers

- Mint: `Create { seed }` | `Close`
- Spend: `Claim` | `Cancel`

## 4. Transactions

### Create (mint `Create { seed }`)

Inputs: sender's wallet UTxOs, including `seed`. Reference input: Settings.
Mint: `+1` stream NFT. Outputs: the stream UTxO, the fee to `treasury`, change.

Rules:
1. Settings is present, `pause_protocol = False`, `0 <= fee_bps <= max_fee_bps`.
2. `seed` is spent; exactly one token of the stream policy is minted, quantity
   1, named `blake2b_256(tx_id ++ u16be(index))`.
3. Exactly one output holds that NFT. It sits at **exactly** the bare stream
   script address (no stake credential, I15), has no reference script and an
   inline `StreamDatum` with `withdrawn = 0`, `total > 0`, `start < end`,
   `deposit >= min_deposit`, an asset that is not the stream NFT, and ADA only
   as `("", "")`. Sender and recipient are well-formed (28-byte payment hash;
   no stake credential or an inline 28-byte one; no pointers), the asset policy
   is empty or 28 bytes and the asset name at most 32 bytes (I14): a stream can
   always be paid out and closed. Both parties have a **key** payment
   credential (I17), and the transaction is signed by the sender's key (I18).
4. Its value is **exactly** `deposit lovelace + total of the asset + the NFT`.
5. If `fee = ceil(total * fee_bps / 10000) > 0`, some output at `treasury`
   holds at least `fee` of the streamed asset. One stream per creation
   transaction, so a single fee output cannot pay for two streams.

The fee is charged once, at creation, rather than on every claim: a per-claim
fee would create treasury outputs below the ledger's min-ADA for small claims
and would make every claim more expensive. The fee is locked in at creation:
a later fee change never affects existing streams. It rounds **up**, so any
stream pays at least one unit whenever `fee_bps > 0`: splitting a payment into
many tiny streams never avoids the fee.

### Claim (spend `Claim`)

Inputs: the stream UTxO (+ recipient's wallet for fees/collateral).
No reference input: **Claim does not read Settings.** Outputs: the continuing
stream UTxO, the claimed funds wherever the recipient wants, change.

Rules (with `now` = the **finite lower bound** of the validity range):
1. The spent UTxO holds exactly one stream NFT of this script; it is the only
   input from this script in the transaction.
2. (Settings is not read: claims work while paused, §5.)
3. The recipient's payment credential authorizes the transaction.
4. `delta = accrued(now) - withdrawn > 0`.
5. **Partial claim** (`accrued(now) < total`): no stream NFT is minted or
   burned, and rule 6 applies.
   **Final claim** (`accrued(now) = total`): the stream closes in the same
   transaction. The stream NFT is burned (exactly `-1` of this stream's token)
   and an output at the sender's address holds at least `deposit` lovelace
   and carries the inline datum `<stream token name>` (I16).
   No continuing output is needed (I13).
6. (Partial claim) Exactly one output holds the stream NFT. It is at the **same full address**
   (payment and stake credential), has no reference script, its datum equals
   the input datum with only `withdrawn := accrued(now)`, and its value is
   **exactly** the input value minus `delta` of the streamed asset.

The ledger rejects a transaction before its lower bound, so the recipient can
never claim "from the future".

Why the final claim closes the stream: a continuation holding only the deposit
and the NFT can fall under the ledger's min-ADA (the inline datum carries two
full addresses), which would make the last claim impossible to build. Closing
on the final claim also saves the sender a second transaction. For the same
reason the default `min_deposit` is 3 ADA, so a partial claim near the end,
whose continuation holds `deposit` plus a few lovelace, always stays above
min-ADA.

### Cancel (spend `Cancel` + mint `Close`)

Inputs: the stream UTxO. Mint: `-1` stream NFT. Outputs: recipient's payout,
sender's refund (deposit + unaccrued remainder), change.

Rules (with `now` = the **finite upper bound** of the validity range):
1. Same genuine-NFT and one-stream-per-transaction checks as Claim.
2. The sender's payment credential authorizes the transaction.
3. The stream NFT is burned (exactly `-1` of this stream's token, nothing else
   of the policy).
4. With `owed = accrued(now) - withdrawn`, if `owed > 0` an output at the
   recipient's address holds at least `owed` of the streamed asset and carries
   the inline datum `<stream token name>` (I16).
5. Settings is **not read**.

Using the upper bound is deliberate: the ledger rejects a transaction after its
upper bound, so `now` is never earlier than real time and the sender cannot
backdate a cancellation to pay less. (The sender may choose a later upper
bound, which only pays the recipient more.) A stream that was never claimed after
`end` can still be closed by the sender with Cancel, which pays the recipient
everything; normally the recipient's final claim closes it.

## 5. Pause

While `pause_protocol = True`, **only Create fails. Claim and Cancel keep
working.** Pausing exists to stop new exposure when something looks wrong, never
to hold anyone's money: a worker can always take what has accrued, and an
employer can always unwind a stream. Neither Claim nor Cancel reads Settings, so
they also keep working if the Settings UTxO is malformed or unavailable. (An
earlier version also blocked Claim; the December 2026 security review flagged that the
admin key could then hold back accrued wages, finding M1.)

Every governance change is announced first: Settings' propose → apply has a
minimum delay (`applyDelay`). `settings-init` defaults to 24 h on public
networks; a pending change is visible to everyone in the app before it can be
applied.

## 6. Invariants

| # | Invariant | Enforced by |
|---|---|---|
| I1 | `withdrawn` only increases; a claim must withdraw a positive amount. | Claim rule 4 |
| I2 | Datum continuity: a claim changes nothing but `withdrawn`. | Claim rule 6 |
| I3 | Exact value conservation: the stream UTxO holds exactly `deposit + (total - withdrawn) + NFT`; nothing leaves beyond `delta`, nothing (e.g. junk tokens) gets in. | Create rule 4, Claim rule 6 |
| I4 | Authorization: Claim = recipient, Cancel = sender, Create = sender (I18). | Claim rule 3, Cancel rule 2 |
| I5 | Never pay more than accrued (floor rounding), and the final claim is exact. | `accrued`, Claim rules 4 and 6 |
| I6 | Time comes from finite validity bounds chosen against the actor: lower bound for Claim, upper bound for Cancel. Infinite bounds are rejected. | Claim/Cancel `now` |
| I7 | The continuing output keeps the full script address, stake credential included (no "twin" output elsewhere). | Claim rule 6 |
| I8 | Only UTxOs holding a stream NFT are streams; the NFT can only be minted next to a valid datum and value. Forged look-alike UTxOs are never spendable as streams. | Create rules 2–4, Claim/Cancel rule 1 |
| I9 | One stream per transaction (no double satisfaction across streams). | Claim/Cancel rule 1, Create rule 2 |
| I10 | Pause stops new streams only: no Create while paused; Claim and Cancel always available and independent of Settings. | Create rule 1, §5 |
| I11 | Governance cannot set a fee above `max_fee_bps`. | Create rule 1 |
| I12 | The creation fee reaches the treasury. | Create rule 5 |
| I13 | The final claim closes the stream: NFT burned, deposit back to the sender. | Claim rule 5 |
| I14 | Streams are always closable: well-formed sender/recipient addresses and asset id. | Create rule 3 |
| I15 | Streams live at the bare script address, so they are always discoverable. | Create rule 3 |
| I16 | Payouts outside the stream UTxO (Cancel payout, final-claim deposit) carry the stream id as inline datum: no double satisfaction with other contracts. | Claim rule 5, Cancel rule 4 |
| I17 | Sender and recipient are key addresses: no script party that could reject the I16 tag, authorize through a permissive withdraw-0, or be Caudal itself. | Create rule 3 |
| I18 | The sender signs the Create: nobody opens a stream in someone else's name. | Create rule 3 |

Each invariant has negative tests in `caudal.ak` (`create_fails_*`,
`claim_fails_*`, `cancel_fails_*`).

## 7. Known limitations

- One asset per stream.
- A sender may create a stream with `start` in the past (it accrues
  immediately). That is the sender's choice and costs only the sender.
- Anyone can send funds to the script address without the NFT; such UTxOs are
  locked forever. They cannot affect real streams.
- Stream parties are key addresses only (I17). Paying to or from a multisig,
  smart wallet or DAO needs a payout datum chosen at creation (so the script
  can spend what Cancel sends it) and an authorizer that checks signatures in
  its withdraw-0 branch; that is a contract change for a later version.
- Settings has a single key authority today. A multi-signature or DAO
  authority needs no change to the stream validator's code (the
  contracts-library accepts a script credential), but the authorities are
  Settings parameters: changing them means launching a new Settings, which
  yields new stream addresses (a redeploy). Existing streams stay at the old
  address until they close.

## 8. Security review (December 2026)

An internal security review of commit `e5a763b` (not a formal external audit)
found no way to steal funds. Its
findings and their fixes, each with tests named `audit_*` in `caudal.ak`:

| # | Severity | Finding | Fix |
|---|---|---|---|
| M1 | Medium | Pausing (or a malformed Settings value) froze accrued wages. | Claim no longer reads Settings (I10). |
| B1 | Low | Governance time-lock defaulted to 0. | `settings-init` defaults to 24 h; the app shows pending changes. |
| B2 | Low | Malformed addresses could create unclosable streams. | Create validates addresses and asset id (I14). |
| B3 | Low | Untagged payouts allowed double satisfaction with other contracts. | Payouts carry the stream id (I16). |
| B4 | Low | Fee rounded to 0 on tiny streams. | Fee rounds up. |
| B5 | Low | Streams with a stake credential were valid but invisible to the app. | Create requires the bare script address (I15). |

A second internal red-team pass (11 December 2026, 30 attack tests) also found
no theft path. Its findings and fixes, with tests named `redteam_*`:

| # | Severity | Finding | Fix |
|---|---|---|---|
| R1 | Low-Medium | A script recipient that rejects the I16 tag could lose a Cancel payout. | Parties must be key addresses (I17). |
| R2 | Low | A script party with a permissive withdraw-0 let anyone claim or cancel. | Parties must be key addresses (I17). |
| R3 | Low | Create did not require the sender's signature (fake "paid by" streams). | The sender signs Create (I18). |
| R4 | Low | Caudal's own script was accepted as a party (a stream nobody can claim). | Parties must be key addresses (I17). |

Property tests (`prop_*`, with `aiken-lang/fuzz`) check over random streams
and instants that accrual stays in `[0, total]`, never exceeds the exact
share, never decreases over time, and that claimed + paid on cancel + refund
always equals `total`; and, against the validator, that claiming exactly the
accrual is accepted while one unit more is rejected (and the same for Cancel).
Tests `doublesat_*` cover several streams or look-alike UTxOs in one
transaction.
