/**
 * Some older generated snapshots encoded absent fields as the literal string
 * "$undefined". Restore those fields before they reach financial calculations.
 */
export function sanitizeGeneratedCompany<T>(company: T): T {
  function restore(value: unknown): unknown {
    if (value === "$undefined") return undefined;
    if (Array.isArray(value)) return value.map(restore);
    if (value && typeof value === "object") {
      const copy: Record<string, unknown> = { ...value };
      for (const key of Object.keys(copy)) {
        const item = copy[key];
        if (item === "$undefined" || item === undefined) delete copy[key];
        else if (item !== null && typeof item === "object") copy[key] = restore(item);
      }
      return copy;
    }
    return value;
  }
  return restore(company) as T;
}
