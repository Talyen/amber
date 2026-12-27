import { useEffect, useMemo, useRef, useState } from "react";

export function useCalculatorPresets<T extends { ticker: string; name: string }>(
  presets: readonly T[],
  selectedTicker: string | null,
  applyPreset: (preset: T) => void,
  resetToCustom: () => void,
) {
  const [query, setQuery] = useState("");
  const [unavailable, setUnavailable] = useState("");
  // Only initialize from the link once. Editing inputs must not restore the preset.
  const initial = useRef({ presets, applyPreset, resetToCustom });
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("ticker")?.trim().toUpperCase();
    if (!requested) return;
    const { presets, applyPreset, resetToCustom } = initial.current;
    const match = presets.find(p => p.ticker === requested);
    const frame = requestAnimationFrame(() => {
      if (match) applyPreset(match);
      else {
        resetToCustom();
        setUnavailable(requested);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const filteredPresets = useMemo(() => {
    const term = query.trim().toLowerCase();
    const first = term ? term.toUpperCase() : selectedTicker;
    const matches = term
      ? presets.filter(p => p.ticker.toLowerCase().includes(term) || p.name.toLowerCase().includes(term))
      : presets;
    const leading = matches.find(p => p.ticker === first);
    if (!leading || (!term && matches.slice(0, 8).includes(leading))) return matches.slice(0, 8);
    return [leading, ...matches.filter(p => p !== leading).slice(0, 7)];
  }, [presets, query, selectedTicker]);

  function clearSearch() {
    setQuery("");
    setUnavailable("");
  }

  const message = unavailable
    ? `No preset for ${unavailable}. Showing custom inputs.`
    : query.trim() && !filteredPresets.length ? "No matching company presets." : "";
  return { query, setQuery, clearSearch, filteredPresets, message };
}
