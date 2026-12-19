async function getAuthHandler() {
  const [{ toNextJsHandler }, { getAuth }] = await Promise.all([
    import("better-auth/next-js"),
    import("@/lib/auth"),
  ]);
  return toNextJsHandler(getAuth());
}

const SESSION_TOKEN_COOKIE_RE = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/;
const SESSION_SET_COOKIE_RE = /^(?:__Secure-)?better-auth\.session_token=([^;]+)/;
const AUTH_HINT_ONE_RE = /(?:^|;\s*)amber_auth_hint=1(?:;|$)/;

function hintCookie(request: Request, value: "0" | "1"): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `amber_auth_hint=${value}; Path=/; Max-Age=604800; SameSite=Lax${secure}`;
}

function withHintCookie(request: Request, response: Response, value: "0" | "1"): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", hintCookie(request, value));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function setsActiveSessionCookie(response: Response): boolean {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  return setCookies.some((cookie) => {
    const match = cookie.match(SESSION_SET_COOKIE_RE);
    if (!match || !match[1]) return false;
    return !/;\s*Max-Age=0(?:;|$)/i.test(cookie);
  });
}

function authUnavailable() {
  return Response.json({ error: "Sign-in is currently unavailable." }, { status: 503 });
}

export async function GET(request: Request) {
  const pathname = new URL(request.url).pathname;
  const cookieHeader = request.headers.get("cookie") ?? "";
  if (pathname === "/api/auth/get-session") {
    if (!SESSION_TOKEN_COOKIE_RE.test(cookieHeader)) {
      return Response.json(null, {
        headers: {
          "Cache-Control": "private, no-store",
          "Set-Cookie": hintCookie(request, "0"),
        },
      });
    }
  }
  if (!process.env.DATABASE_URL) {
    return pathname === "/api/auth/get-session"
      ? Response.json(null, {
          headers: {
            "Cache-Control": "private, no-store",
            "Set-Cookie": hintCookie(request, "0"),
          },
        })
      : authUnavailable();
  }
  const handler = await getAuthHandler();
  const response = await handler.GET(request);
  if (setsActiveSessionCookie(response)) {
    return withHintCookie(request, response, "1");
  }
  if (pathname === "/api/auth/get-session" && response.ok) {
    const bodyText = await response.text();
    const hasSession = bodyText.trim() !== "null" && bodyText.trim() !== "";
    const desiredHint = hasSession ? "1" : "0";
    const headers = new Headers(response.headers);
    if (!hasSession || !AUTH_HINT_ONE_RE.test(cookieHeader)) {
      headers.append("Set-Cookie", hintCookie(request, desiredHint));
    }
    return new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}

export async function POST(request: Request) {
  if (!process.env.DATABASE_URL) return authUnavailable();
  const pathname = new URL(request.url).pathname;
  const handler = await getAuthHandler();
  const response = await handler.POST(request);
  if (pathname === "/api/auth/sign-out") {
    return withHintCookie(request, response, "0");
  }
  if (setsActiveSessionCookie(response)) {
    return withHintCookie(request, response, "1");
  }
  return response;
}
