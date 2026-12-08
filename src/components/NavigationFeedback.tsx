"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

const HOVER_INTENT_MS = 35;
const SHOW_BAR_AFTER_MS = 90;
const GIVE_UP_MS = 10_000;
const MAX_IDLE_WARM = 4;
const NAVIGATION_START_EVENT = "amber:navigation-start";

/** Shows the progress bar for a navigation started in code (router.push) rather than by a link click. */
export function announceNavigation() {
  window.dispatchEvent(new Event(NAVIGATION_START_EVENT));
}

/** The in-app destination of an anchor, or null for external, download, new-tab and API links. */
function internalHref(anchor: HTMLAnchorElement): string | null {
  if (anchor.target && anchor.target !== "_self") return null;
  if (anchor.hasAttribute("download")) return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  if (url.pathname.startsWith("/api/") || /\.[a-z0-9]+$/i.test(url.pathname)) return null;
  return url.pathname + url.search;
}

function anchorFrom(target: EventTarget | null): HTMLAnchorElement | null {
  return target instanceof Element ? target.closest("a[href]") : null;
}

/**
 * Links site-wide skip viewport prefetching to keep request volume low. This
 * prefetches a link once someone shows intent (hover, focus or touch), and
 * shows a thin progress bar after a click so navigation never feels unanswered.
 */
export default function NavigationFeedback() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // The URL a click left from; the bar shows only while the page is still on it.
  const [pendingFrom, setPendingFrom] = useState<string | null>(null);
  const currentKey = `${pathname}?${searchParams.toString()}`;
  const pending = pendingFrom === currentKey;
  const prefetched = useRef(new Set<string>());
  const hoverTimer = useRef<number | undefined>(undefined);
  const barTimer = useRef<number | undefined>(undefined);
  const giveUpTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const prefetch = (href: string | null) => {
      if (!href || prefetched.current.has(href)) return;
      if (href === window.location.pathname + window.location.search) return;
      prefetched.current.add(href);
      router.prefetch(href);
    };
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const anchor = anchorFrom(event.target);
      window.clearTimeout(hoverTimer.current);
      if (!anchor) return;
      const href = internalHref(anchor);
      hoverTimer.current = window.setTimeout(() => prefetch(href), HOVER_INTENT_MS);
    };
    const onIntentNow = (event: Event) => {
      const anchor = anchorFrom(event.target);
      if (anchor) prefetch(internalHref(anchor));
    };
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = anchorFrom(event.target);
      const href = anchor && internalHref(anchor);
      if (!href) return;
      const url = new URL(href, window.location.href);
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      startPending();
    };
    const startPending = () => {
      window.clearTimeout(barTimer.current);
      window.clearTimeout(giveUpTimer.current);
      const from = `${window.location.pathname}?${new URLSearchParams(window.location.search).toString()}`;
      barTimer.current = window.setTimeout(() => setPendingFrom(from), SHOW_BAR_AFTER_MS);
      giveUpTimer.current = window.setTimeout(() => {
        window.clearTimeout(barTimer.current);
        setPendingFrom(null);
      }, GIVE_UP_MS);
    };
    document.addEventListener("pointerover", onPointerOver, { passive: true });
    document.addEventListener("pointerdown", onIntentNow, { passive: true });
    document.addEventListener("touchstart", onIntentNow, { passive: true });
    document.addEventListener("focusin", onIntentNow);
    document.addEventListener("click", onClick, true);
    window.addEventListener(NAVIGATION_START_EVENT, startPending);
    return () => {
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerdown", onIntentNow);
      document.removeEventListener("touchstart", onIntentNow);
      document.removeEventListener("focusin", onIntentNow);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener(NAVIGATION_START_EVENT, startPending);
      window.clearTimeout(hoverTimer.current);
    };
  }, [router]);

  // Once a page settles, warm the few links marked as the likeliest next step (`data-warm`).
  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData) return;
    const warm = () => {
      const anchors = document.querySelectorAll<HTMLAnchorElement>("a[data-warm]");
      let count = 0;
      for (const anchor of anchors) {
        if (count >= MAX_IDLE_WARM) break;
        const href = internalHref(anchor);
        if (!href || prefetched.current.has(href)) continue;
        prefetched.current.add(href);
        router.prefetch(href);
        count += 1;
      }
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warm, { timeout: 3000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(id);
  }, [currentKey, router]);

  // Arriving at the new URL ends the pending state; drop timers left from the click.
  useEffect(() => {
    window.clearTimeout(barTimer.current);
    window.clearTimeout(giveUpTimer.current);
    // Forget the origin too, so returning to it later does not revive the bar.
    const reset = window.setTimeout(() => setPendingFrom(null), 0);
    return () => window.clearTimeout(reset);
  }, [currentKey]);

  return <div aria-hidden="true" className="nav-progress" data-pending={pending ? "true" : undefined} />;
}
