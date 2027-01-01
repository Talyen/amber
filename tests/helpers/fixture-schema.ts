import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let cachedSql: string | undefined;

export function readFixtureSchema() {
  if (cachedSql !== undefined) return cachedSql;
  const schemaHash = createHash("sha256").update(readFileSync("src/db/schema.ts")).digest("hex").slice(0, 16);
  const cacheFile = join(tmpdir(), `amber-fixture-schema-${schemaHash}.sql`);
  if (existsSync(cacheFile)) {
    cachedSql = readFileSync(cacheFile, "utf8");
    return cachedSql;
  }
  const directory = mkdtempSync(join(tmpdir(), "amber-browser-schema-"));
  try {
    execFileSync("node_modules/.bin/drizzle-kit", ["generate", "--dialect=postgresql",
      "--schema=./src/db/schema.ts", `--out=${directory}`]);
    const migration = readdirSync(directory).find((file) => file.endsWith(".sql"))!;
    const sql = readFileSync(join(directory, migration), "utf8");
    const staging = `${cacheFile}.${randomUUID()}.tmp`;
    writeFileSync(staging, sql);
    try {
      renameSync(staging, cacheFile);
    } catch {
      rmSync(staging, { force: true });
    }
    cachedSql = sql;
    return sql;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
