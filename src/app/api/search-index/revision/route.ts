import { connection, NextResponse } from "next/server";
import { getRefreshedValuationPublication } from "@/lib/valuation-snapshot";

export async function GET() {
  await connection();
  const publication = await getRefreshedValuationPublication({ forceCheck: true });
  return NextResponse.json({ revision: publication?.digest ?? null }, {
    headers: { "Cache-Control": "no-store" },
  });
}
