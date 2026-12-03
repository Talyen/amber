/**
 * Some older generated snapshots encoded absent fields as the literal string
 * "$undefined". Restore those fields before they reach financial calculations.
 */
export function sanitizeGeneratedCompany<T>(company: T): T {
  function restore(value: unknown): unknown {
    if (value === "$undefined") return undefined;
    if (Array.isArray(value)) return value.map(restore);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) => {
          const restored = restore(item);
          return restored === undefined ? [] : [[key, restored]];
        }),
      );
    }
    return value;
  }
  return restore(company) as T;
}
