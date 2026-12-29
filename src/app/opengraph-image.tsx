import { ImageResponse } from "next/og";
import { OpenGraphFrame, openGraphSize } from "@/components/OpenGraphFrame";
import { SITE_HOST } from "@/lib/site";

export const dynamic = "force-static";

export const size = openGraphSize;

export const contentType = "image/png";

export default function OpenGraphImage() {
  const pillars = [
    {
      label: "TRUE FREE CASH FLOW",
      title: "FCF minus SBC",
      desc: "Isolates stock-based compensation and real diluted share creep across fiscal years.",
    },
    {
      label: "FAIR VALUE",
      title: "Price vs. value",
      desc: "Compare the closing price with Amber’s estimate and test the assumptions.",
    },
    {
      label: "10-K PROSE DIFFS",
      title: "Material filing shifts",
      desc: "Structured Risk Factor & MD&A changes plus open-market Form 4 insider flows.",
    },
  ];

  return new ImageResponse(
    (
      <OpenGraphFrame>
        {/* Top Brand Row */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <svg width="32" height="32" viewBox="0 0 28 28" fill="none">
              <path
                d="M8.75 4.5H5.75C4.78 4.5 4 5.28 4 6.25V21.75C4 22.72 4.78 23.5 5.75 23.5H8.75"
                stroke="#F2F2F3"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M19.25 4.5H22.25C23.22 4.5 24 5.28 24 6.25V9.25"
                stroke="#F2F2F3"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M24 18.75V21.75C24 22.72 23.22 23.5 22.25 23.5H19.25"
                stroke="#F2F2F3"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="24" cy="14" r="2.2" fill="#E8A43E" />
              <path
                d="M9.75 19.5L14 8.5L18.25 19.5M11.15 16.25H16.85"
                stroke="#F2F2F3"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span
              style={{
                fontSize: 24,
                fontWeight: 600,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                letterSpacing: "-0.02em",
                color: "#F2F2F3",
              }}
            >
              amber
            </span>
          </div>
          <span
            style={{
              fontSize: 18,
              fontWeight: 600,
              color: "#E5A03C",
              letterSpacing: "0.06em",
            }}
          >
            FUNDAMENTAL EQUITY ANALYSIS
          </span>
        </div>

        {/* Hero Headline */}
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div
            style={{
              fontSize: 58,
              fontWeight: 700,
              letterSpacing: "-0.03em",
              lineHeight: 1.08,
              color: "#F2F2F3",
            }}
          >
            Understand any public company in 60 seconds.
          </div>
          <div style={{ fontSize: 24, color: "#9CA0AB" }}>
            Financial trends, business quality and fair value estimates based on SEC filings.
          </div>
        </div>

        {/* 3 Pillar Cards */}
        <div style={{ display: "flex", gap: 20 }}>
          {pillars.map((p) => (
            <div
              key={p.label}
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
                  color: "#E5A03C",
                }}
              >
                {p.label}
              </div>
              <div style={{ fontSize: 24, fontWeight: 700, color: "#F2F2F3" }}>
                {p.title}
              </div>
              <div style={{ fontSize: 15, color: "#9CA0AB", lineHeight: 1.35 }}>
                {p.desc}
              </div>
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
            paddingTop: 18,
            fontSize: 16,
            color: "#8B909E",
          }}
        >
          <span>700+ Public Companies | Official SEC EDGAR XBRL &amp; 10-K/10-Q</span>
          <span style={{ color: "#E5A03C", fontWeight: 700 }}>{SITE_HOST}</span>
        </div>
      </OpenGraphFrame>
    ),
    size
  );
}
