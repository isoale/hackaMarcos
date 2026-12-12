import { defineConfig } from "@playwright/test";

// Browser tests of the web app, in the simulated demo (`?demo`): a local copy
// of the contract with no wallet and no network, so they run the same on a
// laptop and in CI. Structure adapted from Marcos Zinga's caudal-app e2e suite.
// Run: `npm run build && npm run e2e`.
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    locale: "es-AR",
    trace: "off",
  },
  webServer: {
    command: "npx vite preview --port 4173 --strictPort --host 127.0.0.1",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
