import { readFileSync } from "node:fs";
import path from "node:path";

export const dynamic = "force-static";

const skillPath = path.join(process.cwd(), "skills", "amber-finance", "SKILL.md");

export function GET() {
  const content = readFileSync(skillPath, "utf8");
  return new Response(content, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, s-maxage=86400",
    },
  });
}
