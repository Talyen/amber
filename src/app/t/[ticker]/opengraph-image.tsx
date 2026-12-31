import { ImageResponse } from "next/og";
import { OpenGraphFrame, openGraphSize, fallbackImage } from "@/components/OpenGraphFrame";
import { getCompanySnapshot } from "@/data/repository";
import { SITE_HOST } from "@/lib/site";
import { getOfficialValuation } from "@/lib/official-valuation-reader";
import {
  computeAnnualMetrics,
  computeNetDilutionCagr,
  computeFinancialSectorMetrics,
  formatCurrencyCompact, formatShareCount,
  formatPct,
  isFinancialInstitution,
  isReit,
} from "@/lib/finance";

export const revalidate = 604800;

export const size = openGraphSize;

export const contentType = "image/png";

export default async function OpenGraphImage({
  params,
}: {
  params: Promise<{ ticker: string }>;
}) {
  const { ticker } = await params;
  const company = await getCompanySnapshot(ticker, { includeExcerpts: false, forSocialImage: true });

  if (!company) {
    return fallbackImage("Amber: High-Signal Fundamental Analysis", { fontSize: 48, fontWeight: 600 });
  }

  const official = await getOfficialValuation(company.ticker, company.cik, { forSocialImage: true });
  const latest = computeAnnualMetrics(company.annuals.slice(-2)).at(-1)!;
  const netDilutionCagr = computeNetDilutionCagr(company.annuals);
  const sectorNative = isFinancialInstitution(company);
  const reit = isReit(company);
  const sectorMetrics = sectorNative ? computeFinancialSectorMetrics(company) : null;
  const sectorMultiple = reit ? sectorMetrics?.priceToFfo : sectorMetrics?.priceToTbv;

  const kpis = [
    sectorNative ? {
      label: reit ? "PRICE / FFO" : "PRICE / TANGIBLE BOOK",
      value: sectorMultiple == null ? "N/A" : `${sectorMultiple.toFixed(1)}x`,
      sub: "Sector valuation",
      accent: "#E5A03C",
    } : {
      label: `TRUE FCF (${latest.fiscalYear})`,
      value: formatCurrencyCompact(latest.trueFcf),
      sub: `Reported ${formatCurrencyCompact(latest.reportedFcf)}`,
      accent: latest.trueFcf >= 0 ? "#E5A03C" : "#F87171",
    },
    {
      label: "SBC BURDEN",
      value: formatPct(latest.sbcPctRevenue),
      sub: sectorNative || latest.sbcPctReportedFcf === null
        ? formatCurrencyCompact(latest.sbc)
        : `${formatCurrencyCompact(latest.sbc)} (${formatPct(latest.sbcPctReportedFcf, false, 0)} of FCF)`,
      accent: "#D97745",
    },
    {
      label: "NET DILUTION (CAGR)",
      value: formatPct(netDilutionCagr, true),
      sub: `${formatShareCount(latest.dilutedShares)} diluted shares`,
      accent: (netDilutionCagr ?? 0) > 1.5 ? "#F87171" : (netDilutionCagr ?? 0) < -0.5 ? "#4ADE80" : "#F2F2F3",
    },
    {
      label: "AMBER FAIR VALUE",
      value: official.status === "valued" ? `$${official.fairValue.toFixed(2)}` : "Unavailable",
      sub: official.status === "valued" ? `Per share on ${official.valuationDate}` : "No published estimate",
      accent: "#E5A03C",
    },
  ];

  return new ImageResponse(
    (
      <OpenGraphFrame>
        {/* Top Row: Ticker & Brand */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <span
              style={{
                color: "#E5A03C",
                fontSize: 22,
                fontWeight: 700,
                letterSpacing: "0.06em",
              }}
            >
              {company.ticker}
            </span>
            <span style={{ color: "#52525B", fontSize: 20 }}>/</span>
            <span style={{ color: "#9CA0AB", fontSize: 20 }}>
              {company.exchange} / {company.sector}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 14,
                height: 14,
                backgroundColor: "#E5A03C",
                transform: "rotate(45deg)",
              }}
            />
            <span
              style={{
                fontSize: 22,
                fontWeight: 600,
                letterSpacing: "0.08em",
                color: "#F2F2F3",
              }}
            >
              AMBER
            </span>
          </div>
        </div>

        {/* Title */}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div
            style={{
              fontSize: 56,
              fontWeight: 700,
              letterSpacing: "-0.03em",
              color: "#F2F2F3",
            }}
          >
            {company.name}
          </div>
          <div style={{ fontSize: 24, color: "#9CA0AB" }}>
            {company.tagline}
          </div>
        </div>

        {/* 4 KPI Cards */}
        <div style={{ display: "flex", gap: 20 }}>
          {kpis.map((kpi) => (
            <div
              key={kpi.label}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                backgroundColor: "#111317",
                border: "1px solid #23262E",
                borderRadius: 14,
                padding: "22px 24px",
                height: 170,
              }}
            >
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  letterSpacing: "0.06em",
                  color: "#6B707D",
                }}
              >
                {kpi.label}
              </div>
              <div
                style={{
                  fontSize: 38,
                  fontWeight: 700,
                  color: kpi.accent,
                }}
              >
                {kpi.value}
              </div>
              <div style={{ fontSize: 14, color: "#9CA0AB" }}>{kpi.sub}</div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            borderTop: "1px solid #23262E",
            paddingTop: 20,
            fontSize: 16,
            color: "#6B707D",
          }}
        >
          <span>
            {company.cik
              ? `Source: SEC EDGAR ${company.lastFiling.type} (${company.lastFiling.date}) | CIK ${company.cik}`
              : `Source: Global financials (${company.lastFiling.date}) | ${company.exchange}`}
          </span>
          <span style={{ color: "#E5A03C", fontWeight: 700 }}>{`${SITE_HOST}/t/${company.ticker}`}</span>
        </div>
      </OpenGraphFrame>
    ),
    {
      ...size,
      headers: {
        "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000",
      },
    }
  );
}
