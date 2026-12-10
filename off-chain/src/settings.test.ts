import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

function cbor(current: unknown, next: unknown, nextApply: number | null) {
  return serializeData(
    settingsDatumToData({
      current: current as never,
      next: next as never,
      nextApply,
    }),
    "Mesh",
  );
}

describe("Caudal Settings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });

  it.each([true, false])("round-trips paused = %s and the fee through the datum", (paused) => {
    const datum = cbor(
      protocolSettingsData({ paused, feeBps: 30 }),
      protocolSettingsData({ paused: !paused, feeBps: 45 }),
      1_700_000_000_000,
    );
    expect(decodeSettings(datum).state).toEqual({
      paused,
      feeBps: 30,
      pending: { paused: !paused, feeBps: 45, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const datum = cbor(protocolSettingsData({ paused: false, feeBps: 0 }), null, null);
    expect(decodeSettings(datum).state).toEqual({ paused: false, feeBps: 0, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    // The old gift-card shape, `Constr 0 [Bool]`, is not accepted either.
    for (const bad of [mConStr0([5]), mConStr0([mConStr0([])])]) {
      expect(() => decodeSettings(cbor(bad, null, null))).toThrow(
        /not a ProtocolSettings record/,
      );
    }
  });
});
