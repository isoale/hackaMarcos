import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import wasm from "vite-plugin-wasm";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The app imports the off-chain library straight from ../off-chain/src, so the
// browser runs exactly the transaction code the CLI and tests use. `dedupe`
// makes those files share this package's single copy of Mesh.
//
// On a local devnet the browser talks to Yaci DevKit through this dev server
// (/devnet-api → indexer, /devnet-admin → faucet), which avoids CORS.
export default defineConfig({
  plugins: [
    react(),
    wasm(), // es2022 target: top-level await is native, no plugin needed
    nodePolyfills({ include: ["buffer", "crypto", "stream", "util", "process"] }),
  ],
  resolve: {
    dedupe: ["@meshsdk/core", "@contracts-library/meshjs", "@noble/hashes"],
  },
  server: {
    port: 5173,
    fs: { allow: [".."] },
    proxy: {
      "/devnet-api": {
        target: "http://localhost:8080",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/devnet-api/, ""),
      },
      "/devnet-admin": {
        target: "http://localhost:10000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/devnet-admin/, ""),
      },
    },
  },
  build: {
    target: "es2022",
    // Mesh's CBOR dependency (@harmoniclabs/cbor) is CommonJS with circular
    // requires (SubCborRef extends CborRef). Rollup's default hoisting breaks
    // that order in production ("Class extends value undefined"); strict
    // requires evaluate them lazily, like Node and the dev server do.
    commonjsOptions: { strictRequires: true },
  },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
