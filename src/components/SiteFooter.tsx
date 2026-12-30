"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { MethodologyModal } from "@/components/MethodologyModal";

interface SiteFooterProps {
  rightExtra?: ReactNode;
  className?: string;
}

export function SiteFooter({ rightExtra, className = "mt-24" }: SiteFooterProps) {
  return (
    <footer className={`${className} flex flex-wrap items-center justify-between gap-x-8 gap-y-3 border-t border-[var(--border)] pt-5 text-2xs text-[var(--text-muted)]`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {/* Cached HTML can carry last year across January 1. */}
        {/* oxlint-disable-next-line react/purity */}
        <span suppressHydrationWarning>© {new Date().getFullYear()} Amber</span>
        <Link href="/rankings" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Rankings
        </Link>
        <Link href="/sectors" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Sectors
        </Link>
        <Link href="/filings/upcoming" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Filings Calendar
        </Link>
        <Link href="/research" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Research
        </Link>
        <Link href="/reverse-dcf-calculator" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Reverse DCF
        </Link>
        <Link href="/sbc-dilution-calculator" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          SBC Calculator
        </Link>
        <Link href="/fcf-yield-calculator" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          FCF Yield
        </Link>
        <Link href="/rule-of-40-calculator" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Rule of 40
        </Link>
        <Link href="/widgets" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Widgets
        </Link>
        <Link href="/about" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          About
        </Link>
        <Link href="/docs" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          API Docs
        </Link>
        <Link href="/developers" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Developers
        </Link>
        <Link href="/mcp" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          MCP
        </Link>
        <Link href="/contact" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Contact
        </Link>
        <Link href="/privacy" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Privacy
        </Link>
        <Link href="/terms" prefetch={false} className="transition-colors hover:text-[var(--text-primary)]">
          Terms
        </Link>
        <a
          href="https://github.com/Talyen/amber"
          target="_blank"
          rel="noopener noreferrer"
          className="transition-colors hover:text-[var(--text-primary)]"
        >
          GitHub
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <MethodologyModal />
        {rightExtra}
        <span>Not investment advice</span>
      </div>
    </footer>
  );
}
