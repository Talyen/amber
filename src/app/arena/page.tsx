import type { Metadata } from "next";
import { getArenaEntryBenchmarks, getArenaLeaderboard, getSpyBenchmarks, toArenaLeaderboardEntry } from "@/data/arena-repository";
import { getCachedMarketCommunityTheses } from "@/data/community-theses";
import { ArenaLeaderboard } from "@/components/ArenaLeaderboard";
import { arenaMonth } from "@/lib/arena-period";
import { SITE_URL } from "@/lib/site";

export const revalidate = 604800;

export const metadata: Metadata = {
  alternates: { canonical: `${SITE_URL}/arena` },
  title: "Portfolio Arena | Equity Leaderboards",
  description:
    "Track and compare thematic strategy bots and community equity portfolios over time.",
};

export default async function ArenaPage() {
  const entries = getArenaLeaderboard();
  const [portfolios, entryBenchmarks, benchmarks, communityTheses] = await Promise.all([
    entries,
    entries.then(getArenaEntryBenchmarks),
    getSpyBenchmarks(),
    getCachedMarketCommunityTheses(),
  ]);
  return (
    <ArenaLeaderboard
      currentMonth={arenaMonth(new Date())}
      portfolios={portfolios.map(toArenaLeaderboardEntry)}
      benchmarks={benchmarks}
      entryBenchmarks={entryBenchmarks}
      communityTheses={communityTheses}
    />
  );
}
