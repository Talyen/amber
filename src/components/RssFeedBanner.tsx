import { Rss } from "lucide-react";
import { SundaySignalSignup } from "@/components/SundaySignalSignup";

export function RssFeedBanner() {
  return (
    <section aria-label="Subscribe to SEC signals" className="mt-8 card px-5 py-4">
      <SundaySignalSignup
        rss={
          // oxlint-disable-next-line nextjs/no-html-link-for-pages
          <a
            href="/feed.xml"
            aria-label="Subscribe via RSS"
            title="SEC filing changes and insider buys in your RSS reader"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--amber)]"
          >
            <Rss className="h-3.5 w-3.5" aria-hidden="true" />
            RSS
          </a>
        }
      />
    </section>
  );
}
