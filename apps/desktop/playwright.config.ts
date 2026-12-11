import path from "node:path";
import { defineConfig, devices, type PlaywrightTestConfig } from "@playwright/test";
import { type E2eEnvironment, e2eEnvironment } from "./e2e/environment";

// With OPENMUSIC_E2E_URL the caller owns the server. Otherwise this run starts
// its own on ports and a data directory that no other server can be using.
const externalUrl = process.env.OPENMUSIC_E2E_URL;
const local = externalUrl ? null : await e2eEnvironment(process.env);
const baseURL = local === null ? externalUrl : `http://127.0.0.1:${local.studioPort}`;

/** The real backend, and the built studio behind Vite's `/api` proxy. */
const startServers = ({ apiPort, studioPort, dataDir }: E2eEnvironment): PlaywrightTestConfig["webServer"] => {
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  return [
    {
      command: "cargo run --quiet --bin openmusic-server",
      cwd: path.resolve(import.meta.dirname, "../.."),
      url: `${apiUrl}/api/v1/health`,
      timeout: 300_000,
      reuseExistingServer: false,
      env: {
        OPENMUSIC_HOST: "127.0.0.1",
        OPENMUSIC_PORT: String(apiPort),
        OPENMUSIC_ENGINE: "synth",
        OPENMUSIC_DATA_DIR: dataDir,
        OPENMUSIC_STAGE_DELAY_MS: "60",
      },
    },
    {
      command: `bun run build && bun run preview --port ${studioPort}`,
      cwd: import.meta.dirname,
      url: `http://127.0.0.1:${studioPort}`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: { OPENMUSIC_API_URL: apiUrl },
    },
  ];
};

export default defineConfig({
  testDir: "./e2e",
  // `*.test.ts` files belong to Vitest.
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    viewport: { width: 1480, height: 920 },
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1480, height: 920 } } },
  ],
  ...(local === null ? {} : { webServer: startServers(local) }),
});
