import { servePublicApi } from "@/lib/public-api";
import { prefersMarkdown } from "@/lib/http-accept";
import { buildLensList, formatLensListMarkdown } from "@/lib/lens-agent";

export async function GET(request: Request) {
  return servePublicApi(request, async () => {
    const list = buildLensList();
    const format = new URL(request.url).searchParams.get("format");
    if (format === "markdown" || (format !== "json" && prefersMarkdown(request.headers.get("accept")))) {
      return new Response(formatLensListMarkdown(list), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
    }
    return Response.json(list);
  }, "Accept");
}

export {
  publicApiMethodNotAllowed as POST,
  publicApiMethodNotAllowed as PUT,
  publicApiMethodNotAllowed as PATCH,
  publicApiMethodNotAllowed as DELETE,
  publicApiOptions as OPTIONS,
} from "@/lib/public-api";
