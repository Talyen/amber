"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { trackDistribution } from "@/lib/distribution";

export function SundaySignalSignup({ rss }: { rss?: ReactNode }) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  async function subscribe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const email = new FormData(form).get("email");
    setPending(true);
    setStatus(null);
    try {
      const response = await fetch("/api/digest-subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const result = await response.json();
      setStatus({ text: response.ok ? result.message : result.error, error: !response.ok });
      if (response.ok) {
        form.reset();
        trackDistribution("digest_request");
      }
    } catch {
      setStatus({ text: "Could not start signup. Try again later or use RSS.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={subscribe} aria-labelledby="sunday-signal-heading">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2
          id="sunday-signal-heading"
          className="shrink-0 text-sm font-semibold text-[var(--text-primary)]"
          title="A weekly email with SEC filing changes, insider buys, and one Amber research insight"
        >
          Sunday Signal <span className="font-normal text-[var(--text-muted)]">(weekly email)</span>
        </h2>
        <div className="flex min-w-[16rem] flex-1 gap-2">
          <label htmlFor="sunday-signal-email" className="sr-only">Email address</label>
          <input
            id="sunday-signal-email"
            name="email"
            type="email"
            autoComplete="email"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="send"
            readOnly={pending}
            required
            maxLength={254}
            aria-invalid={status?.error ? true : undefined}
            aria-describedby={status ? "sunday-signal-status" : undefined}
            placeholder="you@example.com"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />
          <button
            type="submit"
            disabled={pending}
            className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--amber)] disabled:opacity-60 cursor-pointer"
          >
            {pending ? "Sending…" : "Subscribe"}
          </button>
        </div>
        {rss}
      </div>
      {status && (
        <p
          id="sunday-signal-status"
          role={status.error ? "alert" : "status"}
          className="mt-2 text-xs text-[var(--text-secondary)]"
        >
          {status.text}
        </p>
      )}
    </form>
  );
}
