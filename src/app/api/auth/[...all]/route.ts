import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "@/lib/auth";

const SESSION_TOKEN_COOKIE_RE = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/;

function authUnavailable() {
  return Response.json({ error: "Sign-in is currently unavailable." }, { status: 503 });
}

export async function GET(request: Request) {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/api/auth/get-session") {
    const cookieHeader = request.headers.get("cookie") ?? "";
    if (!SESSION_TOKEN_COOKIE_RE.test(cookieHeader)) {
      return Response.json(null, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }
  }
  if (!process.env.DATABASE_URL) {
    return pathname === "/api/auth/get-session"
      ? Response.json(null, { headers: { "Cache-Control": "private, no-store" } })
      : authUnavailable();
  }
  const handler = toNextJsHandler(getAuth());
  return handler.GET(request);
}

export async function POST(request: Request) {
  if (!process.env.DATABASE_URL) return authUnavailable();
  const handler = toNextJsHandler(getAuth());
  return handler.POST(request);
}
