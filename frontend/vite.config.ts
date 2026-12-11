import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import wasm from "vite-plugin-wasm";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The app imports the off-chain library straight from ../off-chain/src, so the
// browser runs exactly the transaction code the CLI and tests use. `dedupe`
// makes those files share this package's single copy of Mesh.
//
// On a local devnet the browser talks to Yaci DevKit through this dev server
// (/devnet-api → indexer, /devnet-admin → faucet), which avoids CORS.
// Local devnet only: hands the devnet admin key (off-chain/.env.local) to the
// app on this machine, so nobody ever pastes a seed phrase into the page.
// Dev server only (never in a build), loopback only, and only while ../.env
// points at a local devnet (INDEXER_URL set).
function devnetAdmin(): Plugin {
  const readEnv = (path: string) =>
    existsSync(path)
      ? Object.fromEntries(
          readFileSync(path, "utf8")
            .split(/\r?\n/)
            .map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/))
            .filter((m): m is RegExpMatchArray => !!m)
            .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
        )
      : {};
  return {
    name: "caudal-devnet-admin",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__caudal/devnet-admin", (req, res) => {
        const ip = req.socket.remoteAddress ?? "";
        const host = (req.headers.host ?? "").split(":")[0];
        const shared = readEnv(resolve(__dirname, "..", ".env"));
        const local = readEnv(
          resolve(__dirname, "..", "off-chain", ".env.local"),
        );
        const words = String(local.MNEMONIC ?? "")
          .trim()
          .split(/\s+/);
        if (
          !/^(127\.|::1$|::ffff:127\.)/.test(ip) ||
          !["localhost", "127.0.0.1"].includes(host) ||
          !shared.INDEXER_URL ||
          words.length < 12
        ) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        res.end(JSON.stringify({ words }));
      });
    },
  };
}

export default defineConfig({
  plugins: [
    devnetAdmin(),
    react(),
    wasm(), // es2022 target: top-level await is native, no plugin needed
    nodePolyfills({
      include: ["buffer", "crypto", "stream", "util", "process"],
    }),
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
      // Koios for preprod, same-origin (its POST responses lack CORS headers).
      "/koios/preprod": {
        target: "https://preprod.koios.rest",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/koios\/preprod/, "/api/v1"),
      },
      "/devnet-admin": {
        target: "http://localhost:10000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/devnet-admin/, ""),
      },
    },
  },
  // `vite preview` needs the Koios proxy too.
  preview: {
    proxy: {
      "/koios/preprod": {
        target: "https://preprod.koios.rest",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/koios\/preprod/, "/api/v1"),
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
