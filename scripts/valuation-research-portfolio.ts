export interface DecisionScore {
  securityId: string;
  issuerId: string;
  score: number | null;
}

export interface PortfolioSelection {
  eligible: Array<DecisionScore & { score: number }>;
  intended: Array<{ securityId: string; weight: number }>;
  issuerCount: number;
}

/**
 * Freeze the top fifth from decision-time inputs. Distinct listed classes may
 * each be held, but count once toward the minimum number of distinct issuers.
 */
export function selectTopFifth(rows: readonly DecisionScore[], minimumIssuers = 0): PortfolioSelection {
  if (new Set(rows.map(({ securityId }) => securityId)).size !== rows.length) {
    throw new Error("A security appears more than once in the decision roster.");
  }
  if (!Number.isInteger(minimumIssuers) || minimumIssuers < 0 ||
      rows.some(({ securityId, issuerId }) => !securityId || !issuerId)) {
    throw new Error("Portfolio formation requires stable securities and issuer identities.");
  }
  const eligible = rows.flatMap((row) => row.score !== null && Number.isFinite(row.score) ? [{ ...row, score: row.score }] : [])
    .sort((a, b) => b.score - a.score || (a.securityId < b.securityId ? -1 : 1));
  const issuerCount = new Set(eligible.map(({ issuerId }) => issuerId)).size;
  const slots = Math.ceil(eligible.length / 5);
  if (!slots || issuerCount < minimumIssuers) return { eligible, intended: [], issuerCount };
  const cutoff = eligible[slots - 1].score;
  const above = eligible.filter(({ score }) => score > cutoff).length;
  const tied = eligible.filter(({ score }) => score === cutoff).length;
  return {
    eligible, issuerCount,
    intended: eligible.filter(({ score }) => score >= cutoff).map(({ securityId, score }) => ({
      securityId,
      weight: score > cutoff ? 1 / slots : (slots - above) / (slots * tied),
    })),
  };
}
