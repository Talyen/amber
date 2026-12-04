/** Return the first page of a stable sort without sorting or retaining every candidate. */
export function topRanked<T>(entries: Iterable<T>, limit: number, compare: (a: T, b: T) => number): T[] {
  limit = Math.trunc(limit);
  if (!(limit > 0)) return [];

  const leaders: T[] = [];
  let hasCutoff = false;
  for (const candidate of entries) {
    if (hasCutoff && compare(candidate, leaders[limit - 1]) >= 0) continue;
    leaders.push(candidate);
    if (leaders.length === 2 * limit) {
      leaders.sort(compare);
      leaders.length = limit;
      // Later ties belong behind the retained page in a stable sort.
      hasCutoff = true;
    }
  }
  if (!hasCutoff || leaders.length > limit) {
    leaders.sort(compare);
    if (leaders.length > limit) leaders.length = limit;
  }
  return leaders;
}
