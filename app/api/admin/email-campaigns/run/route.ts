import { NextResponse } from "next/server";
import { runActiveCampaigns } from "@/lib/tubex-campaigns";

/** Vercel Cron, 1x por dia (13:00 UTC, entre 10h e 11h de Brasília): envia a parte do dia de cada campanha ativa. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET || "";
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ success: false, error: "unauthorized" }, { status: 401 });
  try {
    return NextResponse.json({ success: true, campaigns: await runActiveCampaigns(Date.now() + 25_000) });
  } catch (error: any) {
    console.error("[TubeX campaigns run]", error);
    return NextResponse.json({ success: false, error: error?.message || "campaign_run_failed" }, { status: 500 });
  }
}
