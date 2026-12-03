import { join } from "node:path";
import { readFileSync } from "node:fs";
import { readVerifiedFiveYear } from "./valuation-research-fair-value-verified-history.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import { readProvisionalFiveYear } from "./valuation-research-fair-value-five-year-tail-score.ts";

type Formation = { cohort: string; forecast: string; threeYearMarksSha256?: string; provisionalFiveYearMarksSha256?: string };
const registry = new URL("../research/valuation/fair-value-broad-operating-registration.json", import.meta.url);
const rules = JSON.parse(readFileSync(registry, "utf8")) as { formations: Record<string, Formation> };
const [packet, originalArchive, provisionalObjects] = process.argv.slice(2);
if (!packet || !originalArchive || !provisionalObjects || process.argv.length !== 5) {
  throw new Error("Supply the restored price packet, original source archive, and provisional marks and source folder.");
}
const evidence = join(packet, "actions");
const june = readVerifiedFiveYear(join(packet, rules.formations["2020-06-30"].forecast), evidence);
const verified = [{ ...june, horizon: 5, priceEvidence: "verified" }];
const other = Object.values(rules.formations).flatMap(({ cohort, forecast, threeYearMarksSha256 }) => {
  if (!threeYearMarksSha256) return [];
  return [{ ...readQualifiedThreeYear(join(packet, forecast), evidence, join(packet, `${cohort}-marks.json`),
    threeYearMarksSha256, join(packet, "objects")), horizon: 3, priceEvidence: "verified" }];
});
const sept = rules.formations["2020-09-30"];
if (!sept.provisionalFiveYearMarksSha256) throw new Error("Missing provisional five-year mark digest.");
const provisional = readProvisionalFiveYear(join(packet, sept.forecast), evidence,
  join(provisionalObjects, "2020q3-five-year-marks.json"), sept.provisionalFiveYearMarksSha256,
  join(provisionalObjects, "objects"), originalArchive);
console.log(JSON.stringify({ windows: [...verified, ...other, { ...provisional, horizon: 5, priceEvidence: "provisional" }] }, null, 2));
