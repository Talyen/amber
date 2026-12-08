import type { companyValuationEvidence } from "@/lib/valuation-evidence";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type Evidence = ReturnType<typeof companyValuationEvidence>;

export function CompanyValuationEvidence({ researchValuation }: Evidence) {
  if (!researchValuation) return null;
  const r = researchValuation;
  const base = r.scenarios.find(s => s.name === "base")!;
  return <section className="card space-y-3 p-5" aria-label="Research valuation">
    <h2 className="text-sm font-semibold">Research valuation</h2>
    <p className="text-sm text-[var(--text-secondary)]">Estimated value per common share as of {r.asOf}. These scenarios depend on paid usage, realized pricing and compute spending.</p>
    <div className="overflow-x-auto"><table className="w-full text-left text-sm tabular-nums">
      <thead><tr><th scope="col">Scenario</th><th scope="col">Present value</th><th scope="col">Sept 2031 target</th><th scope="col">Year-five sales</th></tr></thead>
      <tbody>{r.scenarios.map(s => <tr key={s.name} className="border-t border-[var(--border)]">
        <th scope="row" className="py-2 capitalize">{s.name}</th><td>{money.format(s.fairValue)}</td><td>{money.format(s.target)}</td><td>${Math.round(s.yearFiveRevenueUsdBillions)}B</td>
      </tr>)}</tbody>
    </table></div>
    <p className="text-sm">The base case assumes about ${Math.round(base.yearFiveRevenueUsdBillions)}B of annual sales by September 2031. In the stress case, funding needs exhaust the value attributable to common shareholders.</p>
    <a className="text-sm underline" href={r.sourceUrl}>Source filing</a>
  </section>;
}
