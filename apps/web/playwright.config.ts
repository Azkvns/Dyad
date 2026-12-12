import { defineConfig, devices } from "@playwright/test";

const externalUrl = process.env.DYAD_E2E_URL;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  use: { ...devices["Desktop Chrome"], baseURL: externalUrl ?? "http://127.0.0.1:5173" },
  webServer: externalUrl ? undefined : {
    command: "pnpm dev",
    cwd: "../..",
    url: "http://127.0.0.1:5173",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
