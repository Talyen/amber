"use client";

import { useEffect, useState } from "react";
import { readAllLocalValuationPresets, type SavedValuationPreset } from "./valuation-presets";

const EMPTY_PRESETS: Readonly<Record<string, SavedValuationPreset>> = {};
const PRESETS_UPDATED_EVENT = "amber:valuation-presets-updated";

let cachedServerPresets: { owner: string; presets: SavedValuationPreset[] } | null = null;
let inFlightServerPresets: { owner: string; promise: Promise<SavedValuationPreset[] | null> } | null = null;

export function notifyValuationPresetsUpdated() {
  cachedServerPresets = null;
  inFlightServerPresets = null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PRESETS_UPDATED_EVENT));
  }
}

function loadServerPresets(owner: string): Promise<SavedValuationPreset[] | null> {
  if (cachedServerPresets?.owner === owner) {
    return Promise.resolve(cachedServerPresets.presets);
  }
  if (inFlightServerPresets?.owner === owner) {
    return inFlightServerPresets.promise;
  }
  const promise: Promise<SavedValuationPreset[] | null> = fetch("/api/valuation-presets", { signal: AbortSignal.timeout(10_000) })
    .then((response) => (response.ok ? (response.json() as Promise<{ presets?: SavedValuationPreset[] }>) : null))
    .then((data) => {
      if (!Array.isArray(data?.presets)) return null;
      // A save or sign-out during the request makes this list out of date.
      if (inFlightServerPresets?.promise !== promise) return null;
      cachedServerPresets = { owner, presets: data.presets };
      return data.presets;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightServerPresets?.promise === promise) {
        inFlightServerPresets = null;
      }
    });
  inFlightServerPresets = { owner, promise };
  return promise;
}

function mergePresets(local: Record<string, SavedValuationPreset>, server: SavedValuationPreset[]) {
  const merged: Record<string, SavedValuationPreset> = { ...local };
  for (const preset of server) {
    const existing = merged[preset.ticker];
    if (!existing || Date.parse(preset.updatedAt) >= Date.parse(existing.updatedAt)) {
      merged[preset.ticker] = preset;
    }
  }
  return merged;
}

export function useSavedValuationPresets(owner: string | null) {
  const [snapshot, setSnapshot] = useState<{
    owner: string | null;
    presets: Record<string, SavedValuationPreset>;
  }>();

  useEffect(() => {
    let active = true;
    const sync = () => {
      const local = readAllLocalValuationPresets(owner);
      if (!owner) {
        cachedServerPresets = null;
        inFlightServerPresets = null;
        queueMicrotask(() => {
          if (active) setSnapshot({ owner, presets: local });
        });
        return;
      }

      if (cachedServerPresets?.owner === owner) {
        const merged = mergePresets(local, cachedServerPresets.presets);
        queueMicrotask(() => {
          if (active) setSnapshot({ owner, presets: merged });
        });
        return;
      }

      queueMicrotask(() => {
        if (active) setSnapshot({ owner, presets: local });
      });

      loadServerPresets(owner).then((presets) => {
        if (!active || !presets) return;
        setSnapshot({ owner, presets: mergePresets(local, presets) });
      });
    };

    sync();
    window.addEventListener(PRESETS_UPDATED_EVENT, sync);
    return () => {
      active = false;
      window.removeEventListener(PRESETS_UPDATED_EVENT, sync);
    };
  }, [owner]);

  return snapshot?.owner === owner ? snapshot.presets : EMPTY_PRESETS;
}
