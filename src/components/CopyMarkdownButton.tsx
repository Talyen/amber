"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

interface CopyMarkdownButtonProps {
  markdown: string;
  label?: string;
  className?: string;
}

export function CopyMarkdownButton({
  markdown,
  label = "Copy Markdown",
  className = "",
}: CopyMarkdownButtonProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API unavailable in restricted contexts.
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-2xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--text-primary)] ${className}`}
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-[var(--amber)]" />
          Copied Markdown
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" />
          {label}
        </>
      )}
    </button>
  );
}
