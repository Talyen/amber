"use client";

import { useState, type FormEvent } from "react";
import { Bell, Rss } from "lucide-react";

interface TickerAlertBannerProps {
  ticker: string;
  companyName: string;
}

export function TickerAlertBanner({ ticker, companyName }: TickerAlertBannerProps) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  async function subscribe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const email = String(new FormData(form).get("email") ?? "").trim();
    if (!email) return;
    setPending(true);
    setStatus(null);
    try {
      const response = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, ticker }),
      });
      const result = (await response.json()) as {
        subscribed?: boolean;
        message?: string;
        error?: string;
      };
      if (!response.ok) {
        setStatus({ text: result.error ?? "Could not start alert signup.", error: true });
        return;
      }
      if (result.subscribed) {
        window.dispatchEvent(
          new CustomEvent("amber:filing-alert-saved", { detail: { ticker, email } })
        );
      }
      setStatus({
        text:
          result.message ??
          (result.subscribed
            ? `Subscribed to ${ticker} filing alerts.`
            : `Check your email to confirm ${ticker} filing alerts.`),
        error: false,
      });
      form.reset();
    } catch {
      setStatus({
        text: `Could not reach alerts right now. You can still follow ${ticker} via RSS.`,
        error: true,
      });
    } finally {
      setPending(false);
    }
  }

  const headingId = `ticker-alert-heading-${ticker}`;
  const statusId = `ticker-alert-status-${ticker}`;

  return (
    <section
      aria-labelledby={headingId}
      className="card px-5 py-4"
    >
      <form onSubmit={subscribe} aria-labelledby={headingId}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex shrink-0 items-center gap-2">
            <Bell className="h-3.5 w-3.5 text-[var(--amber)]" aria-hidden="true" />
            <h2
              id={headingId}
              className="text-sm font-semibold text-[var(--text-primary)]"
              title={`Email alerts when ${companyName} files a new 10-K, 10-Q, or 8-K`}
            >
              Track {ticker} filings{" "}
              <span className="font-normal text-[var(--text-muted)]">
                (10-K/10-Q email alerts)
              </span>
            </h2>
          </div>
          <div className="flex min-w-[16rem] flex-1 gap-2">
            <label htmlFor={`ticker-alert-email-${ticker}`} className="sr-only">
              Email address for {ticker} filing alerts
            </label>
            <input
              id={`ticker-alert-email-${ticker}`}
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
              aria-describedby={status ? statusId : undefined}
              placeholder="you@example.com"
              className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <button
              type="submit"
              disabled={pending}
              className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--amber)] disabled:opacity-60 cursor-pointer"
            >
              {pending ? "Sending…" : "Alert me"}
            </button>
          </div>
          <a
            href={`/t/${ticker}/feed.xml`}
            aria-label={`Subscribe to ${ticker} via RSS`}
            title={`${companyName} SEC filings and insider trades RSS feed`}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--amber)]"
          >
            <Rss className="h-3.5 w-3.5" aria-hidden="true" />
            {ticker} RSS
          </a>
        </div>
        {status && (
          <p
            id={statusId}
            role={status.error ? "alert" : "status"}
            className="mt-2 text-xs text-[var(--text-secondary)]"
          >
            {status.text}
          </p>
        )}
      </form>
    </section>
  );
}
