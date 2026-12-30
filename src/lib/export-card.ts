import { canonicalComparisonSlug, type ComparisonEntry } from "@/lib/compare";
import {
  type CompanySnapshot,
  type ComputedAnnual,
  type FiveYearScenarioResult,
  type ReverseDcfResult,
  type ScenarioLens,
  formatCurrencyCompact,
  formatAllocationPct,
  formatPct,
  scenarioIrrLabel,
} from "@/lib/finance";
import { SITE_HOST } from "@/lib/site";
import { formatReverseDcfGrowth } from "@/lib/reverse-dcf-display";

export type CardDeliveryMode = "copy" | "download";
export type CardDeliveryResult = "copied" | "downloaded" | "failed";

interface ExportTheme {
  bg: string;
  surface: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  amber: string;
  reportedBar: string;
  sbcBar: string;
  trueBar: string;
  negativeBar: string;
}

function getExportTheme(): ExportTheme {
  const isDark =
    typeof window !== "undefined" &&
    (document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme &&
        window.matchMedia("(prefers-color-scheme: dark)").matches));

  if (isDark) {
    return {
      bg: "#0B0C0E",
      surface: "#121418",
      border: "#22252C",
      textPrimary: "#F4F4F5",
      textSecondary: "#A1A1AA",
      textMuted: "#71717A",
      amber: "#E5A03C",
      reportedBar: "#3F4552",
      sbcBar: "#C26D3A",
      trueBar: "#E5A03C",
      negativeBar: "#E05D5D",
    };
  }

  return {
    bg: "#FAFAF9",
    surface: "#FFFFFF",
    border: "#E7E5E4",
    textPrimary: "#18181B",
    textSecondary: "#52525B",
    textMuted: "#71717A",
    amber: "#B45309",
    reportedBar: "#D6D3D1",
    sbcBar: "#EA580C",
    trueBar: "#B45309",
    negativeBar: "#DC2626",
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawAmberWatermark(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: ExportTheme,
  sourceNote: string,
  sharePath?: string
) {
  // Subtle bottom divider
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(48, height - 64);
  ctx.lineTo(width - 48, height - 64);
  ctx.stroke();

  // Source attribution on left
  ctx.fillStyle = theme.textMuted;
  ctx.font = '500 13px "Inter", system-ui, -apple-system, sans-serif';
  ctx.textAlign = "left";
  ctx.fillText(sourceNote, 48, height - 30);

  // Subtle Amber wordmark + dynamic domain/path + bracketed [A] mark on right
  const rightX = width - 48;
  const brandLabel = sharePath ? `${SITE_HOST}${sharePath}` : SITE_HOST;
  ctx.fillStyle = theme.textSecondary;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "right";
  ctx.fillText(brandLabel, rightX, height - 30);

  const labelWidth = ctx.measureText(brandLabel).width;
  const markSize = 14;
  const markLeft = rightX - labelWidth - markSize - 8;
  const markTop = height - 41;
  const s = markSize / 28;
  ctx.save();
  ctx.translate(markLeft, markTop);
  ctx.scale(s, s);
  ctx.strokeStyle = theme.textPrimary;
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // Left bracket
  ctx.beginPath();
  ctx.moveTo(8.75, 4.5);
  ctx.lineTo(4, 4.5);
  ctx.lineTo(4, 23.5);
  ctx.lineTo(8.75, 23.5);
  ctx.stroke();
  // Right bracket split for amber dot
  ctx.beginPath();
  ctx.moveTo(19.25, 4.5);
  ctx.lineTo(24, 4.5);
  ctx.lineTo(24, 9.25);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(24, 18.75);
  ctx.lineTo(24, 23.5);
  ctx.lineTo(19.25, 23.5);
  ctx.stroke();
  // Monogram A
  ctx.beginPath();
  ctx.moveTo(9.75, 19.5);
  ctx.lineTo(14, 8.5);
  ctx.lineTo(18.25, 19.5);
  ctx.moveTo(11.15, 16.25);
  ctx.lineTo(16.85, 16.25);
  ctx.stroke();
  // Amber accent dot
  ctx.fillStyle = theme.amber;
  ctx.beginPath();
  ctx.arc(24, 14, 2.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function triggerDownload(canvas: HTMLCanvasElement, filename: string) {
  const link = document.createElement("a");
  link.download = filename;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

export async function deliverCanvasCard(
  canvas: HTMLCanvasElement,
  filename: string,
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  if (
    mode === "copy" &&
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof ClipboardItem !== "undefined"
  ) {
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/png")
      );
      if (blob) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return "copied";
      }
    } catch {
      // Fall back to direct download if browser blocks clipboard image write
    }
  }
  try {
    triggerDownload(canvas, filename);
    return "downloaded";
  } catch {
    return "failed";
  }
}

export function exportTrueFcfCard(
  company: Pick<CompanySnapshot, "ticker" | "name" | "exchange" | "lastFiling">,
  series: ComputedAnnual[],
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  const width = 1200;
  const height = 675;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");

  ctx.scale(scale, scale);
  const theme = getExportTheme();

  // Background
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  // Card surface
  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 16);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header
  ctx.fillStyle = theme.amber;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "left";
  ctx.fillText(`${company.ticker} / ${company.exchange}`, 56, 72);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 28px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(`${company.name}: True Free Cash Flow`, 56, 108);

  const latest = series[series.length - 1];
  ctx.fillStyle = theme.textSecondary;
  ctx.font = '400 15px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(
    `Reported FCF (${formatCurrencyCompact(latest.reportedFcf)}) minus Stock-Based Compensation (${formatCurrencyCompact(latest.sbc)}) = True FCF (${formatCurrencyCompact(latest.trueFcf)})`,
    56,
    136
  );

  // Legend
  const legendItems = [
    { label: "Reported FCF", color: theme.reportedBar },
    { label: "Stock-Based Comp (SBC)", color: theme.sbcBar },
    { label: "True FCF (FCF − SBC)", color: theme.trueBar },
  ];
  let lx = 56;
  ctx.font = '500 13px "Inter", system-ui, -apple-system, sans-serif';
  for (const item of legendItems) {
    ctx.fillStyle = item.color;
    drawRoundedRect(ctx, lx, 162, 12, 12, 3);
    ctx.fill();
    ctx.fillStyle = theme.textSecondary;
    ctx.fillText(item.label, lx + 20, 173);
    lx += ctx.measureText(item.label).width + 44;
  }

  // Chart area
  const chartX = 76;
  const chartY = 205;
  const chartW = width - 132;
  const chartH = 345;

  const allVals = series.flatMap((d) => [d.reportedFcf, d.sbc, d.trueFcf, 0]);
  const maxVal = Math.max(...allVals) * 1.12;
  const minVal = Math.min(...allVals) * 1.12;
  const range = Math.max(1, maxVal - minVal);
  const yFor = (v: number) => chartY + ((maxVal - v) / range) * chartH;
  const zeroY = yFor(0);

  // Horizontal gridlines
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const val = minVal + (range * i) / 4;
    const y = yFor(val);
    ctx.beginPath();
    ctx.moveTo(chartX, y);
    ctx.lineTo(chartX + chartW, y);
    ctx.stroke();

    ctx.fillStyle = theme.textMuted;
    ctx.font = '500 11px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "right";
    ctx.fillText(formatCurrencyCompact(val), chartX - 10, y + 4);
  }

  // Bars
  const groupW = chartW / series.length;
  const barW = Math.min(34, (groupW - 44) / 3);
  const gap = 6;

  series.forEach((d, idx) => {
    const centerX = chartX + idx * groupW + groupW / 2;
    const totalBarsW = barW * 3 + gap * 2;
    const startX = centerX - totalBarsW / 2;

    const bars = [
      { val: d.reportedFcf, color: theme.reportedBar },
      { val: d.sbc, color: theme.sbcBar },
      {
        val: d.trueFcf,
        color: d.trueFcf >= 0 ? theme.trueBar : theme.negativeBar,
      },
    ];

    bars.forEach((b, bIdx) => {
      const bx = startX + bIdx * (barW + gap);
      const by = b.val >= 0 ? yFor(b.val) : zeroY;
      const bh = Math.max(2, Math.abs(yFor(b.val) - zeroY));
      ctx.fillStyle = b.color;
      drawRoundedRect(ctx, bx, by, barW, bh, 3);
      ctx.fill();
    });

    // Fiscal year label
    ctx.fillStyle = theme.textSecondary;
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.fillText(d.fiscalYear, centerX, chartY + chartH + 26);

    // True FCF value above/below
    ctx.fillStyle = d.trueFcf >= 0 ? theme.amber : theme.negativeBar;
    ctx.font = '600 11px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(formatCurrencyCompact(d.trueFcf), centerX, chartY + chartH + 44);
  });

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    `Source: SEC EDGAR ${company.lastFiling.type} (${company.lastFiling.date}) | Accession ${company.lastFiling.accessionNumber}`,
    `/t/${company.ticker}/sbc`
  );

  return deliverCanvasCard(canvas, `amber-${company.ticker.toLowerCase()}-true-fcf.png`, mode);
}

export function exportReverseDcfCard(
  company: Pick<CompanySnapshot, "ticker" | "name" | "lastFiling">,
  params: {
    waccPct: number;
    terminalMultiple: number;
    targetTrueFcfMarginPct: number;
    enterpriseValue: number;
  },
  result: ReverseDcfResult,
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  const width = 1200;
  const height = 675;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");

  ctx.scale(scale, scale);
  const theme = getExportTheme();

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 16);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header
  ctx.fillStyle = theme.amber;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "left";
  ctx.fillText(`${company.ticker} / REVERSE DCF IMPLIED EXPECTATIONS`, 56, 72);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 30px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(company.name, 56, 112);

  // Big implied CAGR hero box
  drawRoundedRect(ctx, 56, 148, 520, 210, 12);
  ctx.fillStyle = theme.bg;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  ctx.fillStyle = theme.textSecondary;
  ctx.font = '500 14px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText("Market-Implied 10Y Revenue CAGR", 84, 190);

  ctx.fillStyle = theme.amber;
  ctx.font = '700 72px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText(formatReverseDcfGrowth(result.impliedRevenueCagrPct, result.clamped), 84, 276);

  ctx.fillStyle = theme.textMuted;
  ctx.font = '400 14px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(
    result.clamped === "negative-ev" ? "Starting enterprise value or revenue is non-positive"
      : result.clamped ? "Implied growth is outside the solver range"
        : `Required annual growth to justify ${formatCurrencyCompact(params.enterpriseValue)} EV`,
    84,
    324
  );

  // Right column: Model Assumptions & Implied Year-10 State
  const atSolverLimit = result.clamped === "high" || result.clamped === "low";
  const stats = [
    { label: "Discount Rate (WACC)", value: formatPct(params.waccPct, false, 2) },
    { label: "Terminal Multiple (True FCF)", value: `${params.terminalMultiple.toFixed(0)}x` },
    { label: "Target Year-10 True FCF Margin", value: formatPct(params.targetTrueFcfMarginPct) },
    { label: atSolverLimit ? "Year-10 Revenue at Solver Limit" : "Implied Year-10 Revenue",
      value: result.clamped === "negative-ev" ? "N/A" : formatCurrencyCompact(result.year10Revenue) },
    { label: atSolverLimit ? "Year-10 True FCF at Solver Limit" : "Implied Year-10 True FCF",
      value: result.clamped === "negative-ev" ? "N/A" : formatCurrencyCompact(result.year10TrueFcf) },
  ];

  stats.forEach((row, i) => {
    const y = 162 + i * 74;
    drawRoundedRect(ctx, 608, y, 536, 58, 10);
    ctx.fillStyle = theme.bg;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.stroke();

    ctx.fillStyle = theme.textSecondary;
    ctx.font = '500 15px "Inter", system-ui, -apple-system, sans-serif';
    ctx.textAlign = "left";
    ctx.fillText(row.label, 632, y + 35);

    ctx.fillStyle = theme.textPrimary;
    ctx.font = '600 18px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "right";
    ctx.fillText(row.value, 1120, y + 35);
  });

  // Bottom callout strip
  drawRoundedRect(ctx, 56, 392, 520, 140, 12);
  ctx.fillStyle = theme.bg;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.fillStyle = theme.textSecondary;
  ctx.font = '600 13px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText("MODEL METHODOLOGY", 84, 428);

  ctx.fillStyle = theme.textMuted;
  ctx.font = '400 14px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText("Solves deterministically for the 10-year revenue CAGR whose", 84, 458);
  ctx.fillText("discounted SBC-adjusted True FCF + terminal multiple equals", 84, 480);
  ctx.fillText("current Enterprise Value (Market Cap + Debt − Cash).", 84, 502);

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    `Amber Reverse DCF | Base FY from SEC ${company.lastFiling.type} (${company.lastFiling.date})`,
    `/t/${company.ticker}/valuation`
  );

  return deliverCanvasCard(
    canvas,
    `amber-${company.ticker.toLowerCase()}-reverse-dcf.png`,
    mode
  );
}

export function exportComparisonCard(
  items: ComparisonEntry[],
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  if (items.length === 0) return Promise.resolve("failed");

  const width = 1200;
  const height = 855;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");

  ctx.scale(scale, scale);
  const theme = getExportTheme();

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 16);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  const tickersLabel = items.map((i) => i.ticker).join("  vs.  ");
  ctx.fillStyle = theme.amber;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "left";
  ctx.fillText(`SIDE-BY-SIDE COMPARISON / ${tickersLabel}`, 56, 72);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 28px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText("True Free Cash Flow, SBC Burden & Implied Growth", 56, 108);

  // Table layout
  const startY = 160;
  const colLabelW = 280;
  const colW = (width - 112 - colLabelW) / items.length;

  // Column headers
  items.forEach((item, idx) => {
    const cx = 56 + colLabelW + idx * colW + colW / 2;
    ctx.fillStyle = theme.amber;
    ctx.font = '700 20px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.fillText(item.ticker, cx, startY);

    ctx.fillStyle = theme.textMuted;
    ctx.font = '400 12px "Inter", system-ui, -apple-system, sans-serif';
    const shortName =
      item.name.length > 18 ? item.name.slice(0, 17) + "…" : item.name;
    ctx.fillText(shortName, cx, startY + 20);
  });

  const metricRows: Array<{
    label: string;
    format: (item: ComparisonEntry) => string;
    color?: (item: ComparisonEntry) => string;
  }> = [
    { label: "Amber fair value / share", format: i => i.officialValuation?.status === "valued" ? `$${i.officialValuation.fairValue.toFixed(2)}` : "Unavailable" },
    { label: "Five-year target / share", format: i => i.officialValuation?.status === "valued" ? `$${i.officialValuation.fiveYearTarget.toFixed(2)}` : "Unavailable" },
    { label: "Valuation date", format: i => i.officialValuation?.status === "valued" ? i.officialValuation.valuationDate : "N/A" },
    {
      label: "Market Cap",
      format: (i) => formatCurrencyCompact(i.marketCap),
    },
    {
      label: "True FCF (FCF − SBC)",
      format: (i) => i.trueFcf === null ? "N/A" : formatCurrencyCompact(i.trueFcf),
      color: (i) => ((i.trueFcf ?? 0) >= 0 ? theme.amber : theme.negativeBar),
    },
    {
      label: "True FCF Margin",
      format: (i) => formatPct(i.trueFcfMargin),
      color: (i) => ((i.trueFcfMargin ?? 0) >= 0 ? theme.textPrimary : theme.negativeBar),
    },
    {
      label: "SBC Burden (% Revenue)",
      format: (i) => formatPct(i.sbcPctRevenue),
      color: () => theme.sbcBar,
    },
    {
      label: "Net Dilution (4Y CAGR)",
      format: (i) => formatPct(i.netDilutionCagr, true),
      color: (i) =>
        (i.netDilutionCagr ?? 0) > 1.5 ? theme.negativeBar : theme.textPrimary,
    },
    {
      label: "Implied 10Y Rev CAGR",
      format: (i) => formatPct(i.impliedCagr),
      color: () => theme.amber,
    },
  ];

  metricRows.forEach((row, rIdx) => {
    const y = startY + 52 + rIdx * 62;
    drawRoundedRect(ctx, 56, y, width - 112, 50, 8);
    ctx.fillStyle = rIdx % 2 === 0 ? theme.bg : theme.surface;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = theme.textSecondary;
    ctx.font = '500 15px "Inter", system-ui, -apple-system, sans-serif';
    ctx.textAlign = "left";
    ctx.fillText(row.label, 76, y + 30);

    items.forEach((item, cIdx) => {
      const cx = 56 + colLabelW + cIdx * colW + colW / 2;
      ctx.fillStyle = row.color ? row.color(item) : theme.textPrimary;
      ctx.font = '600 17px "JetBrains Mono", ui-monospace, monospace';
      ctx.textAlign = "center";
      ctx.fillText(row.format(item), cx, y + 31);
    });
  });

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    `Source: SEC EDGAR 10-K XBRL | Amber Comparison Studio`,
    items.length === 1
      ? `/compare?t=${encodeURIComponent(items[0].ticker)}`
      : `/compare/${canonicalComparisonSlug(items.map(item => item.ticker))}`
  );

  return deliverCanvasCard(
    canvas,
    `amber-compare-${items.map((i) => i.ticker.toLowerCase()).join("-")}.png`,
    mode
  );
}

export interface PortfolioExportPayload {
  holdings: Array<{ ticker: string; weightPct: number; impliedCagr: number | null; trueFcfMargin: number | null }>;
  weightedGap: number | null;
  wTrueMargin: number | null;
  coveredWeight: number;
  cashWeight: number;
  wSbcPct: number;
  wDilution: number | null;
  topSector: [string, number] | null;
}

export function exportPortfolioCard(
  payload: PortfolioExportPayload,
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  const fundedHoldings = payload.holdings.filter(({ weightPct }) => weightPct > 0);
  fundedHoldings.sort((a, b) => b.weightPct - a.weightPct);
  const width = 1200;
  const height = 675;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");

  ctx.scale(scale, scale);
  const theme = getExportTheme();

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 16);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = theme.amber;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "left";
  ctx.fillText(
    `PORTFOLIO SNAPSHOT / ${fundedHoldings.length} HOLDINGS`,
    56,
    72
  );

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 28px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText("Portfolio valuation and business quality", 56, 108);

  // 4 KPI boxes
  const kpis = [
    { label: `FAIR VALUE GAP, ${formatAllocationPct(payload.coveredWeight * 100)} COVERED`, val: formatPct(payload.weightedGap, true), color: theme.amber },
    { label: `TRUE FCF MARGIN, ${formatAllocationPct(payload.cashWeight * 100)} COVERED`, val: formatPct(payload.wTrueMargin), color: theme.textPrimary },
    { label: "WEIGHTED SBC BURDEN", val: formatPct(payload.wSbcPct), color: theme.sbcBar },
    {
      label: "WEIGHTED NET DILUTION",
      val: formatPct(payload.wDilution, true),
      color: (payload.wDilution ?? 0) > 1 ? theme.negativeBar : theme.textPrimary,
    },
  ];

  kpis.forEach((k, i) => {
    const x = 56 + i * 276;
    drawRoundedRect(ctx, x, 142, 258, 118, 10);
    ctx.fillStyle = theme.bg;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.stroke();

    ctx.fillStyle = theme.textMuted;
    ctx.font = '600 11px "Inter", system-ui, sans-serif';
    ctx.fillText(k.label, x + 20, 174);

    ctx.fillStyle = k.color;
    ctx.font = '700 34px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(k.val, x + 20, 226);
  });

  // Top holdings bar list
  ctx.fillStyle = theme.textSecondary;
  ctx.font = '600 13px "Inter", system-ui, sans-serif';
  ctx.fillText("TOP HOLDINGS & WEIGHTS", 56, 304);

  fundedHoldings.slice(0, 6).forEach((h, idx) => {
    const y = 324 + idx * 44;
    drawRoundedRect(ctx, 56, y, 1088, 34, 6);
    ctx.fillStyle = idx % 2 === 0 ? theme.bg : theme.surface;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.stroke();

    ctx.fillStyle = theme.amber;
    ctx.font = '700 14px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "left";
    ctx.fillText(h.ticker, 76, y + 22);

    ctx.fillStyle = theme.textPrimary;
    ctx.font = '500 14px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(`${formatAllocationPct(h.weightPct)} weight`, 180, y + 22);

    ctx.fillStyle = theme.textSecondary;
    ctx.fillText(`True FCF Margin ${formatPct(h.trueFcfMargin)}`, 420, y + 22);

    ctx.textAlign = "right";
    ctx.fillStyle = theme.textPrimary;
    ctx.fillText(`Implied 10Y: ${formatPct(h.impliedCagr)}`, 1120, y + 22);
    ctx.textAlign = "left";
  });

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    payload.topSector
      ? `Top Sector: ${payload.topSector[0]} (${payload.topSector[1].toFixed(0)}%) | SEC EDGAR 10-K/10-Q`
      : `Source: SEC EDGAR 10-K/10-Q | Amber Portfolio Analyzer`,
    "/portfolio"
  );

  return deliverCanvasCard(canvas, "amber-portfolio.png", mode);
}

export function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = w;
      if (lines.length >= maxLines) break;
    } else {
      current = test;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.length > 0) {
    const last = lines[maxLines - 1];
    if (last.length > 3 && text.length > lines.join(" ").length + 4) {
      lines[maxLines - 1] = `${last.slice(0, -1)}…`;
    }
  }
  return lines;
}

export function exportFilingDiffCard(
  payload: {
    ticker: string;
    companyName: string;
    filingType: string;
    filingDate: string;
    category: string;
    section: string;
    materiality: string;
    headline: string;
    priorExcerpt: string;
    currentExcerpt: string;
    signalNote: string;
    accessionNumber: string;
  },
  mode: CardDeliveryMode = "download"
): Promise<CardDeliveryResult> {
  const width = 1200;
  const height = 740;
  const scale = 2;
  const theme = getExportTheme();

  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");
  ctx.scale(scale, scale);

  ctx.fillStyle = theme.surface;
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1);

  // Header
  ctx.fillStyle = theme.amber;
  ctx.font = '700 14px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText(
    `${payload.ticker}  /  SEC ${payload.filingType} (${payload.filingDate})  /  ${payload.category.toUpperCase()}`,
    56,
    60
  );

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 28px "Inter", system-ui, sans-serif';
  const headlineLines = wrapCanvasLines(ctx, payload.headline, width - 112, 2);
  headlineLines.forEach((line, i) => {
    ctx.fillText(line, 56, 104 + i * 36);
  });

  const boxesTop = 104 + headlineLines.length * 36 + 20;
  const boxW = 528;
  const boxH = 310;

  // Left Box: Prior Filing Language
  drawRoundedRect(ctx, 56, boxesTop, boxW, boxH, 10);
  ctx.fillStyle = theme.bg;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  ctx.fillStyle = theme.textMuted;
  ctx.font = '700 12px "Inter", system-ui, sans-serif';
  ctx.fillText("PRIOR FILING LANGUAGE", 78, boxesTop + 34);

  ctx.fillStyle = theme.textSecondary;
  ctx.font = '400 16px "Inter", system-ui, sans-serif';
  const priorLines = wrapCanvasLines(
    ctx,
    `"${payload.priorExcerpt}"`,
    boxW - 44,
    10
  );
  priorLines.forEach((line, i) => {
    ctx.fillText(line, 78, boxesTop + 68 + i * 24);
  });

  // Right Box: Latest Filing Language
  const rightX = 56 + boxW + 32;
  drawRoundedRect(ctx, rightX, boxesTop, boxW, boxH, 10);
  ctx.fillStyle =
    theme.bg === "#0B0C0E"
      ? "rgba(229, 160, 60, 0.08)"
      : "rgba(180, 83, 9, 0.06)";
  ctx.fill();
  ctx.strokeStyle = theme.amber;
  ctx.stroke();

  ctx.fillStyle = theme.amber;
  ctx.font = '700 12px "Inter", system-ui, sans-serif';
  ctx.fillText("→  LATEST FILING LANGUAGE", rightX + 22, boxesTop + 34);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '500 16px "Inter", system-ui, sans-serif';
  const currLines = wrapCanvasLines(
    ctx,
    `"${payload.currentExcerpt}"`,
    boxW - 44,
    10
  );
  currLines.forEach((line, i) => {
    ctx.fillText(line, rightX + 22, boxesTop + 68 + i * 24);
  });

  // Amber Take Footer Box
  const takeY = boxesTop + boxH + 24;
  drawRoundedRect(ctx, 56, takeY, width - 112, 86, 10);
  ctx.fillStyle = theme.bg;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  ctx.fillStyle = theme.amber;
  ctx.font = '700 12px "Inter", system-ui, sans-serif';
  ctx.fillText("WHY IT MATTERS", 78, takeY + 28);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '400 15px "Inter", system-ui, sans-serif';
  const takeLines = wrapCanvasLines(ctx, payload.signalNote, width - 156, 2);
  takeLines.forEach((line, i) => {
    ctx.fillText(line, 78, takeY + 52 + i * 22);
  });

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    `SEC EDGAR ${payload.accessionNumber}  |  ${payload.companyName}`,
    `/t/${payload.ticker}/filings`
  );

  return deliverCanvasCard(
    canvas,
    `amber-${payload.ticker.toLowerCase()}-filing-diff.png`,
    mode
  );
}

export function exportScenarioThesisCard(
  company: CompanySnapshot,
  assumptions: {
    lens: ScenarioLens;
    revGrowthPct: number;
    targetMarginPct: number;
    exitMultiple: number;
    thesisNote?: string | null;
  },
  projection: FiveYearScenarioResult,
  mode: CardDeliveryMode = "copy"
): Promise<CardDeliveryResult> {
  const width = 1200;
  const height = 675;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve("failed");

  ctx.scale(scale, scale);
  const theme = getExportTheme();

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 16);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  const lensLabel = {
    pe: "Earnings (P/E)", ffo: "Funds From Operations", ebit: "Operating (EBIT)", fcf: "Free Cash Flow",
  }[assumptions.lens];

  ctx.fillStyle = theme.amber;
  ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = "left";
  ctx.fillText(`5-YEAR VALUATION THESIS  /  ${lensLabel.toUpperCase()}`, 56, 72);

  ctx.fillStyle = theme.textPrimary;
  ctx.font = '600 32px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(`${company.name} (${company.ticker})`, 56, 114);

  ctx.fillStyle = theme.textSecondary;
  ctx.font = '400 16px "Inter", system-ui, -apple-system, sans-serif';
  ctx.fillText(
    `Current Price $${company.price.toFixed(2)}, market cap ${formatCurrencyCompact(company.marketCap)}`,
    56,
    144
  );

  // Main KPI cards
  const irr = projection.irrPct;
  const irrColor =
    irr !== null && irr >= 12
      ? "#4ADE80"
      : irr !== null && irr >= 8
        ? theme.amber
        : theme.negativeBar;

  const kpis = [
    {
      label: `5Y ${scenarioIrrLabel(assumptions.lens).toUpperCase()}`,
      value: irr !== null ? `${formatPct(irr, true)}/yr` : "N/A",
      sub: `${projection.upsidePct >= 0 ? "+" : ""}${projection.upsidePct.toFixed(0)}% modeled price gap`,
      color: irrColor,
    },
    {
      label: "5-YEAR EXIT VALUE / SHARE",
      value: `$${projection.yr5TargetPrice.toFixed(2)}`,
      sub: `Scenario fair value (${projection.hurdleRatePct.toFixed(1)}%): $${projection.fairValueToday.toFixed(2)}`,
      color: theme.textPrimary,
    },
    {
      label: "YEAR-5 METRIC",
      value: formatCurrencyCompact(projection.yr5TrueFcf),
      sub: `Year-5 Rev ${formatCurrencyCompact(projection.yr5Rev)}`,
      color: theme.amber,
    },
  ];

  kpis.forEach((kpi, idx) => {
    const x = 56 + idx * 366;
    const y = 178;
    const w = 346;
    const h = 152;
    drawRoundedRect(ctx, x, y, w, h, 12);
    ctx.fillStyle = theme.bg;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.stroke();

    ctx.fillStyle = theme.textMuted;
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(kpi.label, x + 22, y + 34);

    ctx.fillStyle = kpi.color;
    ctx.font = '700 38px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(kpi.value, x + 22, y + 92);

    ctx.fillStyle = theme.textSecondary;
    ctx.font = '400 13px "Inter", system-ui, -apple-system, sans-serif';
    ctx.fillText(kpi.sub, x + 22, y + 124);
  });

  // Assumptions strip
  drawRoundedRect(ctx, 56, 356, width - 112, 118, 12);
  ctx.fillStyle = theme.bg;
  ctx.fill();
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  const inputs = [
    { label: "YEAR-1 REVENUE GROWTH", value: formatPct(assumptions.revGrowthPct, true) },
    { label: `TARGET ${lensLabel.toUpperCase()} MARGIN`, value: formatPct(assumptions.targetMarginPct) },
    { label: "EXIT MULTIPLE", value: `${assumptions.exitMultiple.toFixed(1)}×` },
  ];

  inputs.forEach((inp, idx) => {
    const x = 84 + idx * 356;
    ctx.fillStyle = theme.textMuted;
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(inp.label, x, 396);
    ctx.fillStyle = theme.textPrimary;
    ctx.font = '700 28px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(inp.value, x, 438);
  });

  if (assumptions.thesisNote?.trim()) {
    ctx.fillStyle = theme.textSecondary;
    ctx.font = '400 15px "Inter", system-ui, -apple-system, sans-serif';
    const noteLines = wrapCanvasLines(ctx, `“${assumptions.thesisNote.trim()}”`, width - 120, 2);
    noteLines.forEach((line, i) => {
      ctx.fillText(line, 56, 514 + i * 24);
    });
  } else {
    ctx.fillStyle = theme.textMuted;
    ctx.font = '400 14px "Inter", system-ui, -apple-system, sans-serif';
    ctx.fillText(
      `Stress-test these assumptions interactively at ${SITE_HOST}/t/${company.ticker}/valuation`,
      56,
      522
    );
  }

  drawAmberWatermark(
    ctx,
    width,
    height,
    theme,
    `Source: SEC EDGAR ${company.lastFiling.type} (${company.lastFiling.date})  |  5-Year Scenario Model`,
    `/t/${company.ticker}/valuation`
  );

  return deliverCanvasCard(
    canvas,
    `amber-${company.ticker.toLowerCase()}-thesis.png`,
    mode
  );
}
