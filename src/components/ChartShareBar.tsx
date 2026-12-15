"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Code2, Copy, Download } from "lucide-react";
import type { CardDeliveryMode, CardDeliveryResult } from "@/lib/export-card";
import { SITE_URL } from "@/lib/site";
import { trackDistribution } from "@/lib/distribution";

interface ChartShareBarProps {
  onDeliverCard: (mode: CardDeliveryMode) => Promise<CardDeliveryResult>;
  /** Optional relative embed path, e.g. "/embed/NVDA?chart=sankey" */
  embedPath?: string;
  /** Optional canonical page path for Markdown attribution, e.g. "/t/NVDA" */
  pagePath?: string;
  /** Optional label for Markdown link, e.g. "NVDA Revenue Flow on Amber" */
  embedTitle?: string;
}

export function ChartShareBar({
  onDeliverCard,
  embedPath,
  pagePath,
  embedTitle = "Interactive chart on Amber",
}: ChartShareBarProps) {
  const [status, setStatus] = useState<"idle" | "working" | CardDeliveryResult>("idle");
  const [embedOpen, setEmbedOpen] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState<"iframe" | "markdown" | null>(null);
  const [manualCopy, setManualCopy] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!embedOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setEmbedOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setEmbedOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [embedOpen]);

  useEffect(() => {
    if (status !== "copied" && status !== "downloaded") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function handleAction(mode: CardDeliveryMode) {
    setStatus("working");
    try {
      const result = await onDeliverCard(mode);
      setStatus(result);
      if (result !== "failed") trackDistribution(result === "copied" ? "chart_copy" : "chart_download");
    } catch {
      setStatus("failed");
    }
  }

  const origin =
    typeof window !== "undefined" && window.location.origin && !window.location.origin.includes("localhost")
      ? window.location.origin
      : SITE_URL;
  const fullEmbedUrl = embedPath ? `${origin}${embedPath}` : "";
  const fullPageUrl = pagePath ? `${origin}${pagePath}` : origin;
  const iframeCode = `<iframe src="${fullEmbedUrl}" title="${embedTitle}" width="100%" height="520" style="border:0;border-radius:12px;overflow:hidden;" loading="lazy"></iframe>`;
  const markdownCode = `[${embedTitle}](${fullPageUrl})`;

  async function copyText(kind: "iframe" | "markdown", text: string) {
    setManualCopy(false);
    try {
      await navigator.clipboard.writeText(text);
      if (kind === "iframe") trackDistribution("embed_copy");
      setCopiedSnippet(kind);
      window.setTimeout(() => setCopiedSnippet(null), 1800);
    } catch {
      const snippet = popoverRef.current?.querySelector(`[data-snippet="${kind}"]`);
      if (snippet) {
        const range = document.createRange();
        range.selectNodeContents(snippet);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setManualCopy(true);
    }
  }

  return (
    <div ref={popoverRef} data-open={embedOpen || undefined} className="chart-share relative inline-flex items-center gap-0.5">
      <button
        type="button"
        disabled={status === "working"}
        onClick={() => handleAction("copy")}
        title={status === "copied" ? "Copied PNG" : "Copy PNG"}
        aria-label={status === "copied" ? "Copied PNG" : "Copy PNG"}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {status === "copied" ? (
          <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>

      <button
        type="button"
        disabled={status === "working"}
        onClick={() => handleAction("download")}
        aria-label="Download PNG card"
        title="Download PNG"
        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {status === "downloaded" ? (
          <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
        ) : (
          <Download className="h-3.5 w-3.5" />
        )}
      </button>

      {status === "failed" && (
        <p role="alert" className="absolute right-0 top-full z-20 mt-1 w-52 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2 text-xs text-[var(--text-primary)]">
          Could not export the PNG. Try again.
        </p>
      )}

      {embedPath && (
        <button
          type="button"
          onClick={() => { setManualCopy(false); setEmbedOpen((prev) => !prev); }}
          aria-expanded={embedOpen}
          aria-label="Embed or share chart"
          title="Embed chart in Substack, blog, or Markdown"
          className={`inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] cursor-pointer ${embedOpen ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]" : ""}`}
        >
          <Code2 className="h-3.5 w-3.5" />
        </button>
      )}

      {embedOpen && embedPath && (
        <div
          role="dialog"
          aria-label="Embed chart options"
          className="absolute right-0 top-full z-30 mt-1.5 w-[min(360px,calc(100vw-2rem))] rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-3.5 shadow-xl"
        >
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            Embed or cite this chart
          </div>

          {manualCopy && <p role="status" className="mt-2 text-xs">Clipboard access is unavailable. Copy the selected snippet manually.</p>}
          <div className="mt-3 space-y-2.5">
            <div>
              <div className="mb-1 flex items-center justify-between text-2xs">
                <span className="font-medium text-[var(--text-secondary)]">HTML Embed (&lt;iframe&gt;)</span>
                <button
                  type="button"
                  onClick={() => copyText("iframe", iframeCode)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--amber)] hover:underline cursor-pointer"
                >
                  {copiedSnippet === "iframe" ? (
                    <>
                      <Check className="h-3 w-3 text-[var(--positive)]" />
                      Copied
                    </>
                  ) : (
                    "Copy HTML"
                  )}
                </button>
              </div>
              <pre data-snippet="iframe" className="font-mono-num overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 text-2xs text-[var(--text-secondary)]">
                {iframeCode}
              </pre>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-2xs">
                <span className="font-medium text-[var(--text-secondary)]">Markdown link (Substack / Reddit)</span>
                <button
                  type="button"
                  onClick={() => copyText("markdown", markdownCode)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--amber)] hover:underline cursor-pointer"
                >
                  {copiedSnippet === "markdown" ? (
                    <>
                      <Check className="h-3 w-3 text-[var(--positive)]" />
                      Copied
                    </>
                  ) : (
                    "Copy Markdown"
                  )}
                </button>
              </div>
              <pre data-snippet="markdown" className="font-mono-num overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 text-2xs text-[var(--text-secondary)]">
                {markdownCode}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
