/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "devnet" (local Yaci DevKit, the default) or "preprod". */
  readonly VITE_CARDANO_NETWORK?: string;
  /** Blockfrost project id for preprod (not needed on the devnet). */
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  /** Optional Koios token (preprod works without one). */
  readonly VITE_KOIOS_TOKEN?: string;
  /** "1" forces the simulated in-browser demo. */
  readonly VITE_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
