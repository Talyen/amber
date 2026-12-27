import { createHmac } from "node:crypto";
import { test as base } from "@playwright/test";
import { Client } from "pg";

export { expect } from "@playwright/test";

// Only tests that request a database fixture need local Postgres.
export const test = base.extend<{ db: Client }>({
  db: async ({}, provide) => {
    const connectionString = process.env.AMBER_BROWSER_TEST_DATABASE_URL;
    test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");
    if (!connectionString) throw new Error("Missing browser fixture database.");
    const db = new Client({ connectionString });
    await db.connect();
    try {
      await provide(db);
    } finally {
      await db.end();
    }
  },
});

export function accountCookie(account: "owner" | "reader") {
  const token = `${account}-fixture-token`;
  const signature = createHmac("sha256", process.env.AMBER_BROWSER_TEST_AUTH_SECRET!).update(token).digest("base64");
  return { name: "better-auth.session_token", value: encodeURIComponent(`${token}.${signature}`) };
}

export function accountHeaders(account: "owner" | "reader") {
  const cookie = accountCookie(account);
  return { Cookie: `${cookie.name}=${cookie.value}` };
}
