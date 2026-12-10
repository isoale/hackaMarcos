# Evidencia de pruebas

Salida real de las pruebas, corridas contra un devnet Yaci local con
`CARDANO_INIT_REQUIRE_DEVNET=1`: si el devnet no responde, la integración falla
en vez de saltearse. Para reproducirla: `just test` (levanta un devnet efímero;
el puerto 8080 tiene que estar libre).

```text
## commit: 589a717 (+ working tree) · 2026-12-10T20:39:52Z
### 1. just build-on-chain + aiken check
      Summary 71 checks, 0 errors, 0 warnings
### 2. off-chain unit tests
tsc OK
 ✓ src/history.test.ts (6 tests) 28ms
 ✓ src/settings.test.ts (6 tests) 113ms
 ✓ src/stream.test.ts (10 tests) 259ms
 Test Files  3 passed (3)
      Tests  22 passed (22)
### 3. frontend typecheck + production build
tsc OK
- Use build.rollupOptions.output.manualChunks to improve chunking: https://rollupjs.org/configuration-options/#output-manualchunks
- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.
✓ built in 18.70s
### 4. devnet smoke test (devnet/integration.test.mjs), CARDANO_INIT_REQUIRE_DEVNET=1
Testing Yaci devnet.
✓ Indexer serving the chain (latest block: hash=b3d3d78a56c91625e68bf8eb90e6cab417ea228ae780ade9c1e53972a903bc85, height=309, slot=2100).
✓ Blueprint loaded: 3 validator(s) ready to deploy against the devnet.
Devnet integration smoke test passed.
### 5. off-chain e2e (stream.integration.test.ts), CARDANO_INIT_REQUIRE_DEVNET=1
 ✓ src/stream.integration.test.ts (1 test) 239708ms
   ✓ Caudal on a Yaci devnet > streams, claims, closes on the final claim, pauses (claims still work), and cancels 239707ms
 Test Files  1 passed (1)
      Tests  1 passed (1)
   Duration  241.08s (transform 132ms, setup 0ms, collect 1.01s, tests 239.71s, environment 0ms, prepare 84ms)
## done 2026-12-10T20:54:56Z
```
