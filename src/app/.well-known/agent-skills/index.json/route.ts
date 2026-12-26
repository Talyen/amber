import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";

export const dynamic = "force-static";

const skillPath = path.join(process.cwd(), "skills", "amber-finance", "SKILL.md");

export function GET() {
  const bytes = readFileSync(skillPath);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

  return NextResponse.json(
    {
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: [
        {
          name: "amber-finance",
          type: "skill-md",
          description:
            "Research US public companies with Amber's SEC filing changes, insider buys, True FCF, stock-based compensation, share dilution, Reverse DCF, and 5-year official valuations.",
          url: "/.well-known/agent-skills/amber-finance/SKILL.md",
          digest,
        },
      ],
    },
    {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, s-maxage=86400",
      },
    }
  );
}
