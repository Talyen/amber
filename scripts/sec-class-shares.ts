import { SaxesParser } from "saxes";

/**
 * SEC Company Facts omits every fact tagged by share class. An issuer with several common classes can
 * therefore have no company-wide share count there. The filing's own XBRL instance still has them.
 */
export interface ClassShareCounts {
  /** Company-wide diluted shares by period end. Comparative periods can cover only the largest class. */
  annual: Map<string, number>;
  /** The largest class alone, on the same basis in every filing, so a restatement shows a split. */
  largestClass: Map<string, number>;
  quarterly: Map<string, number>;
  /** All common shares outstanding on the cover page date. */
  outstanding?: { asOf: string; shares: number };
}

const classAxes = new Set(["StatementClassOfStockAxis", "ClassesOfShareCapitalAxis", "ClassesOfOrdinarySharesAxis"]);
const dilutedTags = new Set(["WeightedAverageNumberOfDilutedSharesOutstanding", "AdjustedWeightedAverageShares"]);
const basicTags = new Set(["WeightedAverageNumberOfSharesOutstandingBasic", "WeightedAverageShares"]);
const coverTag = "EntityCommonStockSharesOutstanding";
/** Securities listed on the cover that are not common shares, or that repackage common shares already counted. */
const notCommon = /preferred|preference|depositary|warrant|right|note|debenture|unit/i;
const trailingName = (qname: string) => qname.split(":").at(-1) ?? "";
const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);

interface Context { entity?: string; start?: string; end?: string; dimensions: { axis: string; member: string }[]; typed?: boolean }

export function extractClassShareCounts(xml: string, cik: string): ClassShareCounts {
  const contexts = new Map<string, Context>();
  const values: { contextId: string; tag: string; value: number }[] = [];
  const instance = "http://www.xbrl.org/2003/instance";
  const parser = new SaxesParser({ xmlns: true });
  let context: Context | undefined;
  let leaf: ((value: string) => void) | undefined;
  let content = "";
  parser.on("opentag", ({ uri, local, attributes }) => {
    leaf = undefined;
    content = "";
    if (uri === instance && local === "context" && attributes.id?.value) {
      context = { dimensions: [] };
      contexts.set(attributes.id.value, context);
    } else if (context) {
      const current = context;
      if (local === "identifier") leaf = value => { current.entity = value; };
      else if (local === "startDate") leaf = value => { current.start = value; };
      else if (local === "endDate" || local === "instant") leaf = value => { current.end = value; };
      else if (local === "typedMember") current.typed = true;
      else if (local === "explicitMember") {
        leaf = value => current.dimensions.push({ axis: attributes.dimension?.value ?? "", member: value });
      }
    } else if (dilutedTags.has(local) || basicTags.has(local) || local === coverTag) {
      const contextId = attributes.contextRef?.value;
      if (contextId) leaf = value => { if (Number(value) > 0) values.push({ contextId, tag: local, value: Number(value) }); };
    }
  });
  parser.on("text", value => { if (leaf) content += value; });
  parser.on("closetag", ({ uri, local }) => {
    leaf?.(content.trim());
    leaf = undefined;
    if (uri === instance && local === "context") context = undefined;
  });
  parser.write(xml).close();

  const cover = new Map<string, number>();
  let coverDate = "";
  const periods = new Map<string, { end: string; days: number; diluted: Map<string, number>; basic: Map<string, number> }>();
  for (const { contextId, tag, value } of values) {
    const ctx = contexts.get(contextId);
    if (!ctx?.end || ctx.typed || Number(ctx.entity) !== Number(cik) || ctx.dimensions.length !== 1) continue;
    const [{ axis, member }] = ctx.dimensions;
    const shareClass = trailingName(member);
    if (!classAxes.has(trailingName(axis)) || notCommon.test(shareClass)) continue;
    if (tag === coverTag) {
      cover.set(shareClass, value);
      if (ctx.end > coverDate) coverDate = ctx.end;
    } else if (ctx.start) {
      const key = `${ctx.start}/${ctx.end}`;
      const period = periods.get(key) ?? {
        end: ctx.end, days: (Date.parse(ctx.end) - Date.parse(ctx.start)) / 86_400_000, diluted: new Map(), basic: new Map(),
      };
      (dilutedTags.has(tag) ? period.diluted : period.basic).set(shareClass, value);
      periods.set(key, period);
    }
  }
  // Some covers also report the total of the listed classes.
  let coverTotal = sum(cover.values());
  for (const [shareClass, shares] of cover) {
    if (cover.size > 2 && Math.abs(shares * 2 / coverTotal - 1) < 1e-4) {
      cover.delete(shareClass);
      coverTotal -= shares;
      break;
    }
  }

  /**
   * A convertible class is often already inside another class's diluted average. Otherwise each class
   * reports only itself. The larger of the biggest diluted average and the cover total covers both cases.
   */
  const reportEnd = [...periods.values()].reduce((end, period) => period.end > end ? period.end : end, "");
  const companyWide = (end: string, diluted: Map<string, number>) => {
    const largest = Math.max(0, ...diluted.values());
    return cover.size > 1 && end === reportEnd ? Math.max(largest, coverTotal) : largest;
  };
  const result: ClassShareCounts = { annual: new Map(), largestClass: new Map(), quarterly: new Map() };
  let latest: { end: string; days: number; conversion: number } | undefined;
  for (const { end, days, diluted, basic } of periods.values()) {
    if (!diluted.size) continue;
    const target = days >= 330 && days <= 380 ? result.annual : days >= 75 && days <= 115 ? result.quarterly : undefined;
    target?.set(end, companyWide(end, diluted));
    if (target === result.annual) result.largestClass.set(end, Math.max(...diluted.values()));
    // Conversion can create more shares than the convertible class has outstanding.
    const conversion = Math.max(0, ...[...diluted].map(([shareClass, shares]) =>
      shares - (basic.get(shareClass) ?? shares) - (coverTotal - (cover.get(shareClass) ?? 0))));
    if (!latest || end > latest.end || (end === latest.end && days < latest.days)) latest = { end, days, conversion };
  }
  if (coverTotal > 0) result.outstanding = { asOf: coverDate, shares: coverTotal + (cover.size > 1 ? latest?.conversion ?? 0 : 0) };
  return result;
}
