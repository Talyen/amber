import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { activeArenaEntryForUser } from "@/data/arena-entry";
import { getDb } from "@/db";
import { arenaPortfolios, arenaPositions } from "@/db/schema";
import { arenaMonth } from "@/lib/arena-period";
import { getAuth } from "@/lib/auth";

export async function GET(request: Request) {
  const db = getDb();
  if (!db) {
    return NextResponse.json({ error: "Arena is unavailable." }, { status: 503 });
  }

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session?.user) {
      return NextResponse.json({ error: "Sign in to view your Arena entry." }, { status: 401 });
    }

    const [port] = await db
      .select({
        id: arenaPortfolios.id,
        handle: arenaPortfolios.handle,
        title: arenaPortfolios.title,
        thesis: arenaPortfolios.thesis,
        avatarIcon: arenaPortfolios.avatarIcon,
        nav: arenaPortfolios.nav,
        lockedAt: arenaPortfolios.lockedAt,
        lastRebalancedAt: arenaPortfolios.lastRebalancedAt,
        positions: sql<Array<{ ticker: string; weightPct: number }>>`(
          select coalesce(json_agg(json_build_object('ticker', ${arenaPositions.ticker}, 'weightPct', ${arenaPositions.weightPct})), '[]'::json)
          from ${arenaPositions} where ${eq(arenaPositions.portfolioId, arenaPortfolios.id)}
        )`,
      })
      .from(arenaPortfolios)
      .where(activeArenaEntryForUser(session.user.id, arenaMonth(new Date())))
      .limit(1);

    if (!port) {
      return NextResponse.json({ portfolio: null });
    }

    return NextResponse.json({
      portfolio: {
        id: port.id,
        handle: port.handle,
        title: port.title,
        thesis: port.thesis,
        avatarIcon: port.avatarIcon ?? "compass",
        nav: port.nav,
        lockedAt: port.lockedAt.toISOString(),
        lastRebalancedAt: (port.lastRebalancedAt ?? port.lockedAt).toISOString(),
        positions: port.positions,
      },
    });
  } catch {
    return NextResponse.json({ error: "Could not load your Arena entry." }, { status: 503 });
  }
}
