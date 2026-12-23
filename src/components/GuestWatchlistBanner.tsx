"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import { openAuthDialog } from "@/components/AuthButton";

const DISMISS_KEY = "amber-dismiss-watchlist-sync";

function isDismissed(): boolean {
  try {
    return typeof window !== "undefined" && window.sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

interface GuestWatchlistBannerProps {
  count: number;
  minCount?: number;
  className?: string;
}

export function GuestWatchlistBanner({
  count,
  minCount = 2,
  className = "mt-3",
}: GuestWatchlistBannerProps) {
  const { data: session, isPending } = authClient.useSession();
  const [dismissed, setDismissed] = useState(isDismissed);

  if (isPending || session || dismissed || count < minCount) {
    return null;
  }

  function dismiss() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Ignore storage failures.
    }
  }

  return (
    <div
      role="status"
      className={`${className} flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3.5 py-2 text-xs text-[var(--text-primary)]`}
    >
      <p className="min-w-0 flex-1">
        You have {count} {count === 1 ? "company" : "companies"} saved in this browser. Sign in to sync your watchlist across devices and get filing alerts.
      </p>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={openAuthDialog}
          className="rounded-md bg-[var(--cta-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90 cursor-pointer"
        >
          Sign in
        </button>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss watchlist sync reminder"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
