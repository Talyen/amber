import { NextResponse } from "next/server";
import { and, desc, eq, exists, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { companies, userWatchlists } from "@/db/schema";
import { getAuth } from "@/lib/auth";
import { parseWatchlistRequest } from "@/lib/watchlist-request";

function selectTickers(db: NonNullable<ReturnType<typeof getDb>>, userId: string) {
  return db
    .select({ ticker: userWatchlists.ticker })
    .from(userWatchlists)
    .where(eq(userWatchlists.userId, userId))
    .orderBy(desc(userWatchlists.createdAt));
}

export async function GET(request: Request) {
  const db = getDb();
  if (!db) return NextResponse.json({ tickers: [], authenticated: false });

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session?.user) {
      return NextResponse.json({ tickers: [], authenticated: false });
    }

    return NextResponse.json({
      tickers: (await selectTickers(db, session.user.id)).map(({ ticker }) => ticker),
      authenticated: true,
    });
  } catch {
    return NextResponse.json({ tickers: [], authenticated: false });
  }
}

export async function POST(request: Request) {
  const db = getDb();
  if (!db) {
    return NextResponse.json({ error: "Database unavailable." }, { status: 503 });
  }

  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const edit = parseWatchlistRequest(body);
  if ("error" in edit) return NextResponse.json(edit, { status: 400 });

  const userId = session.user.id;
  const list = selectTickers(db, userId);
  if ("tickers" in edit) {
    if (edit.tickers.length === 0) {
      return NextResponse.json({ tickers: (await list).map(({ ticker }) => ticker) });
    }
    const insert = db.execute(sql`
      insert into ${userWatchlists} (id, user_id, ticker)
      select ${userId} || ':' || ${companies.ticker}, ${userId}, ${companies.ticker}
      from ${companies} where ${inArray(companies.ticker, edit.tickers)}
      on conflict do nothing
    `);
    const [, rows] = await db.batch([insert, list]);
    return NextResponse.json({ tickers: rows.map(({ ticker }) => ticker) });
  }

  const { ticker, action } = edit;
  const item = and(eq(userWatchlists.userId, userId), eq(userWatchlists.ticker, ticker));
  const [company] = await db
    .select({
      watched: action === "toggle"
        ? exists(db.select({ id: userWatchlists.id }).from(userWatchlists).where(item))
        : sql<boolean>`false`,
    })
    .from(companies)
    .where(eq(companies.ticker, ticker))
    .limit(1);

  if (!company) {
    return NextResponse.json({ error: "Unknown ticker." }, { status: 404 });
  }

  const remove = action === "remove" || company.watched;
  const mutation = remove ? db.delete(userWatchlists).where(item) : db.insert(userWatchlists)
    .values({ id: `${userId}:${ticker}`, userId, ticker })
    .onConflictDoNothing();
  const [, rows] = await db.batch([mutation, list]);
  return NextResponse.json({ tickers: rows.map(({ ticker }) => ticker) });
}
