import { settingsRefFor, type SettingsDeployment } from "./settings.js";
import type { CaudalParams } from "./stream.js";

// A Caudal deployment: everything needed to re-derive the Settings instance
// and the parameterised `stream` validator. It names only public chain data,
// so it is committed (deployments/<network>.json at the project root) and read
// by both the CLI and the frontend. Pure: safe in a browser.

export type CaudalDeployment = {
  /** "preprod", "preview", "mainnet" or "devnet". */
  network: string;
  settings: SettingsDeployment;
  /** Bech32 address that receives creation fees. */
  treasury: string;
  maxFeeBps: number;
  /** Lovelace, as a decimal string (JSON has no bigint). */
  minDeposit: string;
  /** Derived, for humans (README, explorers); recomputed on save. */
  derived?: {
    settingsPolicyId: string;
    settingsAddress: string;
    streamPolicyId: string;
    streamAddress: string;
  };
};

/** Defaults for a new deployment. */
export const DEFAULT_MAX_FEE_BPS = 100; // 1 %
export const DEFAULT_MIN_DEPOSIT = 3_000_000n; // 3 ADA: keeps every continuation above min-ADA (spec §4 Claim)

/** The `stream` validator parameters of a deployment. */
export function caudalParamsFor(deployment: CaudalDeployment, networkId: number): CaudalParams {
  return {
    settings: settingsRefFor(deployment.settings, networkId),
    treasury: deployment.treasury,
    maxFeeBps: deployment.maxFeeBps,
    minDeposit: BigInt(deployment.minDeposit),
  };
}
