import type { CSSProperties } from "react";

/** Filled share of an `amber-range` track, clamped to the slider's bounds. */
export function rangeProgress(value: number, min: number, max: number): string {
  if (!(max > min) || !Number.isFinite(value)) return "0%";
  const clamped = Math.min(max, Math.max(min, value));
  return `${(((clamped - min) / (max - min)) * 100).toFixed(1)}%`;
}

/** Inline style that keeps an `amber-range` fill in step with its thumb. */
export function rangeProgressStyle(value: number, min: number, max: number): CSSProperties {
  return { "--range-progress": rangeProgress(value, min, max) } as CSSProperties;
}
