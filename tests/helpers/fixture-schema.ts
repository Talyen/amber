import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function readFixtureSchema() {
  const directory = mkdtempSync(join(tmpdir(), "amber-browser-schema-"));
  try {
    execFileSync("node_modules/.bin/drizzle-kit", ["generate", "--dialect=postgresql",
      "--schema=./src/db/schema.ts", `--out=${directory}`]);
    const migration = readdirSync(directory).find((file) => file.endsWith(".sql"))!;
    return readFileSync(join(directory, migration), "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
