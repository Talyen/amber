"use client";

import Link from "next/link";
import { Moon, Sun } from "lucide-react";
import { AmberLogo } from "@/components/AmberLogo";
import { AuthButton } from "@/components/AuthButton";
import { CommandSearch } from "@/components/CommandSearch";
import { setTheme, useSystemDark, useTheme } from "@/lib/theme";

interface TopNavProps {
  activeTicker?: string;
  hideNavSearch?: boolean;
  activeRoute?:
    | "index"
    | "compare"
    | "portfolio"
    | "arena"
    | "feed"
    | "ticker"
    | "settings"
    | "legal";
}

const NAV_LINKS: Array<{
  href: string;
  label: string;
  route: NonNullable<TopNavProps["activeRoute"]>;
}> = [
  { href: "/", label: "Explore", route: "index" },
  { href: "/feed", label: "Feed", route: "feed" },
  { href: "/compare", label: "Compare", route: "compare" },
  { href: "/portfolio", label: "Portfolio", route: "portfolio" },
  { href: "/arena", label: "Arena", route: "arena" },
];

function navLinkClass(isActive: boolean) {
  return `relative inline-flex shrink-0 items-center rounded-md px-2.5 py-1.5 text-xs transition-colors ${
    isActive
      ? "bg-[var(--surface-subtle)] font-medium text-[var(--text-primary)] ring-1 ring-inset ring-[var(--border)]"
      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]/60 hover:text-[var(--text-primary)]"
  }`;
}

export function TopNav({ activeTicker, hideNavSearch = false, activeRoute }: TopNavProps) {
  const currentRoute = activeRoute ?? (activeTicker ? "ticker" : "index");
  const theme = useTheme();
  const systemDark = useSystemDark();
  const isDark = theme === "dark" || (theme === "system" && systemDark);

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)]/80 backdrop-blur-xl backdrop-saturate-150">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
        <div className="flex items-center gap-6 min-w-0">
          <Link
            href="/"
            prefetch={false}
            className="inline-flex h-8 shrink-0 items-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--amber)] rounded-lg"
            aria-label="Amber Home"
          >
            <AmberLogo />
          </Link>

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-0.5 md:flex"
          >
            {NAV_LINKS.map((item) => {
              const isActive = currentRoute === item.route;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  prefetch={false}
                  aria-current={isActive ? "page" : undefined}
                  className={navLinkClass(isActive)}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!hideNavSearch && <CommandSearch variant="nav" />}

          <button
            type="button"
            onClick={() => setTheme(isDark ? "light" : "dark")}
            aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] transition-colors hover:border-[var(--border)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber)] cursor-pointer"
          >
            {theme !== null ? (
              isDark ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )
            ) : (
              <span className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>

          <AuthButton />
        </div>
      </div>

      <nav
        aria-label="Mobile navigation"
        className="flex items-center justify-between gap-1 overflow-x-auto px-3 pb-2 max-[370px]:px-1 max-[370px]:gap-0 max-[370px]:[&>a]:px-1 md:hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {NAV_LINKS.map((item) => {
          const isActive = currentRoute === item.route;
          return (
            <Link
              key={item.href}
              href={item.href}
              prefetch={false}
              aria-current={isActive ? "page" : undefined}
              className={navLinkClass(isActive)}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
