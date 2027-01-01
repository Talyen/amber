import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

const url = "http://127.0.0.1:3118";
const postgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
let env: Record<string, string> = { DATABASE_URL: "", RESEND_API_KEY: "" };

if (postgresUrl) {
  const database = new URL(postgresUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(database.hostname)) {
    throw new Error("Browser database tests require local Postgres.");
  }
  database.pathname = `/amber_browser_${randomUUID().replaceAll("-", "")}`;
  process.env.AMBER_BROWSER_TEST_DATABASE_URL ??= database.href;
  process.env.AMBER_BROWSER_TEST_AUTH_SECRET ??= randomUUID();
  const resendEnabled = process.env.AMBER_TEST_DIGEST_RESEND !== "0";
  process.env.AMBER_TEST_DIGEST_RESEND ??= resendEnabled ? "1" : "0";

  env = {
    ...env,
    DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
    RESEND_API_KEY: resendEnabled ? "amber-fixture-resend" : "",
    VERCEL: "1",
    REVALIDATE_SECRET: "local-fixture-purge",
    BETTER_AUTH_URL: url,
    BETTER_AUTH_SECRET: process.env.AMBER_BROWSER_TEST_AUTH_SECRET,
    AMBER_BROWSER_TEST_DATABASE_URL: process.env.AMBER_BROWSER_TEST_DATABASE_URL,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import="${resolve("tests/browser/postgres-preload.mjs")}"`.trim(),
  };
}

export default defineConfig({
  testDir: "./tests/browser",
  globalSetup: postgresUrl ? "./tests/browser/postgres-setup.ts" : undefined,
  // Pure HTTP/API specs run in their own project without launching Chromium.
  // Purging the shared feed replaces its prerendered fixture with live SQL
  // rows. Exercise that transition after the journeys using the original feed.
  projects: [
    { name: "api", testMatch: /api-security-and-contracts\.spec\.ts$/ },
    { name: "journeys", testIgnore: /(?:market-snapshot|api-security-and-contracts)\.spec\.ts$/ },
    { name: "revalidation", testMatch: /market-snapshot\.spec\.ts$/, dependencies: ["journeys", "api"] },
  ],
  // The app, Postgres and browsers share four CI cores. More workers only add contention.
  workers: process.env.CI ? 3 : undefined,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["dot"], ["github"]] : undefined,
  use: { baseURL: url, browserName: "chromium", trace: process.env.CI ? "on-first-retry" : "off" },
  webServer: {
    command: "next start --hostname 127.0.0.1 --port 3118",
    url,
    env,
    timeout: 60_000,
  },
});
