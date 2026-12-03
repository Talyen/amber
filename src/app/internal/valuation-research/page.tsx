import type { Metadata } from "next";
import Link from "next/link";
import { operatingWithheldReason } from "@/lib/operating-valuation/withheld-reason";
import { notFound } from "next/navigation";
import { join } from "node:path";
import { loadOperatingValuationPreview } from "@/lib/operating-valuation/operating-preview";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Operating valuation research",
  robots: { index: false, follow: false },
};

const route = "/internal/valuation-research";
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const percent = new Intl.NumberFormat("en-US", { style: "percent" });
const compactUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact" });
const day = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
const header = "px-3 py-3 text-sm font-medium whitespace-nowrap";
const cell = "text-left text-sm tabular-nums whitespace-nowrap lg:px-3 lg:py-4 lg:text-right";
const mobileLabel = "block whitespace-normal text-[var(--text-secondary)] lg:hidden";


export default async function OperatingValuationResearch({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; show?: string }>;
}) {
  const directory = process.env.AMBER_OPERATING_PREVIEW_DIR;
  if (process.env.NODE_ENV !== "development" || !directory) notFound();

  const parameters = await searchParams;
  const query = typeof parameters.q === "string" ? parameters.q.trim().slice(0, 80) : "";
  const all = parameters.show === "all";
  const preview = loadOperatingValuationPreview(directory, join(process.cwd(), "research", "valuation"),
    process.env.AMBER_OPERATING_PREVIEW_QUALIFICATION_SHA256);
  const shortlist = preview.valued.filter(company => company.onFiveYearShortlist && company.capitalizationUsd >= 100e9);
  const needle = query.toLowerCase();
  const matches = (company: { ticker: string; name: string }) =>
    company.ticker.toLowerCase().includes(needle) || company.name.toLowerCase().includes(needle);
  const selected = needle ? preview.valued.filter(matches) : all ? preview.valued : shortlist;
  const withheld = needle ? preview.withheld.filter(matches) : all ? preview.withheld : [];

  return (
    <main className="mx-auto max-w-6xl px-4 pt-12 pb-16 sm:px-8">
      <header className="border-b border-[var(--border)] pb-7">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Operating valuation research</h1>
        <p className="mt-3 text-base text-[var(--text-secondary)]">
          Dated forecasts from the {day.format(new Date(preview.formationSession))} close.
          Targets are future USD per share. Entry ceilings apply a {percent.format(preview.minimumDiscount)} discount
          after discounting the target at {percent.format(preview.benchmarkRate)} per year.
        </p>
      </header>

      <form action={route} method="get" className="mt-7 flex flex-wrap items-end gap-3" role="search">
        <label className="grid gap-2 text-sm font-medium">
          Company or ticker
          <input
            name="q"
            type="search"
            defaultValue={query}
            placeholder="Search the dated roster"
            className="w-64 max-w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base"
          />
        </label>
        {all && <input type="hidden" name="show" value="all" />}
        <button type="submit" className="cursor-pointer rounded-md bg-[var(--amber-soft)] px-4 py-2 text-base font-medium">Search</button>
      </form>

      <nav aria-label="Forecast views" className="mt-7 flex flex-wrap gap-5 border-b border-[var(--border)] text-sm">
        <Link href={route} aria-current={!all && !query ? "page" : undefined} className="border-b-2 border-transparent py-2 aria-[current=page]:border-[var(--amber)]">
          $100B+ shortlist ({shortlist.length})
        </Link>
        <Link href={`${route}?show=all`} aria-current={all && !query ? "page" : undefined} className="border-b-2 border-transparent py-2 aria-[current=page]:border-[var(--amber)]">
          All screened companies ({preview.coveredUniverse})
        </Link>
      </nav>

      <section className="mt-7" aria-labelledby="forecast-title">
        <h2 id="forecast-title" className="text-2xl font-semibold">
          {query ? `Results for “${query}”` : all ? "Dated valuation targets" : "Five-year shortlist"}
        </h2>
        {selected.length ? (
          <div className="mt-4">
            <table className="block w-full lg:table">
              <thead className="hidden border-y border-[var(--border)] text-[var(--text-secondary)] lg:table-header-group">
                <tr>
                  <th scope="col" className={`${header} text-left`}>Company</th>
                  <th scope="col" className={`${header} text-right`}>Market cap</th>
                  <th scope="col" className={`${header} text-right`}>Close</th>
                  <th scope="col" className={`${header} text-right`}>3-year target</th>
                  <th scope="col" className={`${header} text-right`}>5-year target</th>
                  <th scope="col" className={`${header} text-right`}>7-year target · exploratory</th>
                  <th scope="col" className={`${header} text-right`}>5-year entry ceiling</th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-[var(--border)] border-t border-[var(--border)] lg:table-row-group lg:border-t-0">
                {selected.map(company => (
                  <tr key={company.securityId} className="grid grid-cols-3 gap-x-2 gap-y-3 py-4 lg:table-row lg:p-0">
                    <th scope="row" className="col-span-full text-left text-sm lg:px-3 lg:py-4">
                      <span className="block text-base font-semibold">{company.ticker}</span>
                      <span className="block font-normal text-[var(--text-secondary)]">{company.name}</span>
                      <span className="block font-normal text-[var(--text-secondary)]">
                        {company.provisional ? "Provisional earnings" : "Filing period"} · {company.filingPeriodEnd}
                      </span>
                    </th>
                    <td className={`${cell} order-last lg:order-none`}>
                      <span className={mobileLabel}>Market cap</span>
                      {compactUsd.format(company.capitalizationUsd)}
                    </td>
                    <td className={`${cell} order-last lg:order-none`}>
                      <span className={mobileLabel}>Formation close</span>
                      {usd.format(company.formationPriceUsdPerShare)}
                    </td>
                    {company.targets.map(target => (
                      <td className={cell} key={target.years}>
                        <span className={mobileLabel}>{target.years}-year target{target.evidenceStatus === "exploratory" ? " · exploratory" : ""}</span>
                        {usd.format(target.futureUsdPerShare)}
                      </td>
                    ))}
                    <td className={`${cell} order-last font-semibold lg:order-none`}>
                      <span className={mobileLabel}>5-year entry ceiling</span>
                      {usd.format(company.targets[1].entryCeilingUsdPerShare)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : !withheld.length && <p className="mt-3 text-[var(--text-secondary)]">No forecasts match this view.</p>}
      </section>

      {withheld.length > 0 && (
        <section className="mt-10 border-t border-[var(--border)] pt-6" aria-labelledby="withheld-title">
          <h2 id="withheld-title" className="text-2xl font-semibold">Withheld estimates</h2>
          <ul className="mt-4 divide-y divide-[var(--border)]">
            {withheld.map(company => (
              <li key={company.securityId} className="grid gap-1 py-3 text-sm sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)] sm:gap-4">
                <strong>{company.ticker}</strong>
                <span>{company.name}</span>
                <span className="first-letter:uppercase text-[var(--text-secondary)]">{operatingWithheldReason(company.reason)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
