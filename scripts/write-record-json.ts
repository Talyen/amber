import fs from "node:fs";

export function writeRecordJson(filename: string, data: readonly object[] | Readonly<Record<string, unknown>>) {
  // Generated datasets remain searchable and show changes one record at a time.
  if (Array.isArray(data)) {
    fs.writeFileSync(filename, `[\n${data.map((record) => JSON.stringify(record)).join(",\n")}\n]\n`);
    return;
  }

  const entries = Object.entries(data).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  fs.writeFileSync(filename, `{\n${entries.join(",\n")}\n}\n`);
}
