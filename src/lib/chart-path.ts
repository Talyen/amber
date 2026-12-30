/** SVG line through yearly points. A missing year starts a new segment instead of being drawn across. */
export function yearlyLinePath(points: Array<{ year: number; x: number; y: number }>): string {
  return points
    .map(({ year, x, y }, index) =>
      `${index > 0 && year - points[index - 1].year === 1 ? "L" : "M"} ${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(" ");
}
