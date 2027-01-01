import { createHmac } from "node:crypto";
import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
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

export const MOCK_SESSION = {
  session: { id: "browser-test-session", userId: "browser-test-owner", expiresAt: "2099-01-01T00:00:00Z" },
  user: { id: "browser-test-owner", name: "Fixture", email: "browser@example.test", emailVerified: true },
};

/** Stubs /api/auth/get-session with a mock session (or dynamic getter). */
export async function mockSignedIn(
  page: Page,
  session: unknown | (() => unknown) = MOCK_SESSION,
) {
  await page.route("**/api/auth/get-session*", (route) =>
    route.fulfill({ json: typeof session === "function" ? (session as () => unknown)() : session })
  );
}

/** Simulates a browser environment where navigator.clipboard is unavailable. */
export async function disableClipboard(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
}

/** Records text drawn onto any 2D canvas on the page along with its y-coordinate. */
export async function captureCanvasText(page: Page) {
  const labels: string[] = [];
  const positions = new Map<string, number>();
  await page.exposeFunction("__amberRecordCanvasText", (text: string, y: number) => {
    labels.push(text);
    positions.set(text, y);
  });
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      void (window as unknown as { __amberRecordCanvasText: (text: string, y: number) => void })
        .__amberRecordCanvasText(args[0], args[2]);
      return original.apply(this, args);
    };
  });
  return { labels, positions };
}

/** Triggers the fixture revalidation endpoint and asserts a 2xx response. */
export async function revalidateFixture(request: APIRequestContext, data: object) {
  const response = await request.post("/api/revalidate", {
    headers: { Authorization: "Bearer local-fixture-purge" },
    data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}
