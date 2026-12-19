const NOT_FOUND_BODY = JSON.stringify({
  code: "endpoint_not_found",
  error: "This API endpoint does not exist.",
  message: "This API endpoint does not exist.",
  resolution: "Inspect /openapi.json or /docs for supported public endpoints.",
});

const NOT_FOUND_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers":
    "X-API-Version, RateLimit, RateLimit-Policy, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, Deprecation, Sunset, Link",
  "Cache-Control": "no-store",
  "X-API-Version": "1.0",
};

function notFoundResponse() {
  return new Response(NOT_FOUND_BODY, { status: 404, headers: NOT_FOUND_HEADERS });
}

export const GET = notFoundResponse;
export const POST = notFoundResponse;
export const PUT = notFoundResponse;
export const PATCH = notFoundResponse;
export const DELETE = notFoundResponse;
