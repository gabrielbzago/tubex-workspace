import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { isTubeXOwner, ownerDeliveryEmail } from "@/lib/tubex-owner";
import { achievementEmailAttachments, buildAchievementEmail } from "@/lib/achievement-email";
import { pickFeatured } from "@/lib/tubex-milestones";
import { getResendFromEmail } from "@/lib/resend-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => ({}));
  const ownerTest = body?.ownerTest === true;
  if (ownerTest && !(await isTubeXOwner(user))) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const email = ownerTest ? await ownerDeliveryEmail(user) : String(user.email || "").trim();
  if (!email) return NextResponse.json({ error: "account_email_not_found" }, { status: 400 });

  const apiKey = process.env.RESEND_API_KEY;
  const from = getResendFromEmail();
  if (!apiKey || !from) return NextResponse.json({ error: "resend_not_configured" }, { status: 503 });

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("creator_channel_profiles")
    .select("channel_title,channel_thumbnail,subscriber_count,total_views")
    .eq("user_id", user.id)
    .maybeSingle();
  if (profileError) return NextResponse.json({ error: "profile_read_failed" }, { status: 500 });

  const { data: unlocked, error: achievementError } = await supabaseAdmin
    .from("user_achievements")
    .select("achievement_code,achieved_value,unlocked_at,evidence,achievement_catalog(metric,threshold)")
    .eq("user_id", user.id)
    .order("unlocked_at", { ascending: false })
    .limit(1000);
  if (achievementError) return NextResponse.json({ error: "achievement_read_failed" }, { status: 500 });
  // Mesma conquista que aparece em destaque na tela.
  const latest = pickFeatured((unlocked || []).map((row: any) => ({ ...row, metric: row.achievement_catalog?.metric || "", threshold: Number(row.achievement_catalog?.threshold || 0) })));

  let sample: { achievement_code: string; achieved_value: number; unlocked_at: string | null } | undefined = latest;
  if (!sample && ownerTest) {
    const { data: example, error } = await supabaseAdmin.from("achievement_catalog")
      .select("code,title,description,tier,points,threshold").eq("active", true)
      .order("threshold", { ascending: true }).limit(1).maybeSingle();
    if (error) return NextResponse.json({ error: "achievement_read_failed" }, { status: 500 });
    if (example) sample = { achievement_code: example.code, achieved_value: example.threshold, unlocked_at: new Date().toISOString() };
  }
  if (!sample) return NextResponse.json({ error: "no_unlocked_achievement" }, { status: 409 });

  const { data: achievement } = await supabaseAdmin
    .from("achievement_catalog")
    .select("title,description,tier,points")
    .eq("code", sample.achievement_code)
    .maybeSingle();

  const attachments = await achievementEmailAttachments();
  const html = buildAchievementEmail({
    title: achievement?.title || "Conquista TubeX",
    description: achievement?.description || "Você alcançou um novo marco.",
    channel: profile?.channel_title || (ownerTest ? "Canal de demonstração" : "Seu canal"),
    value: sample.achieved_value || 0,
    channelLogo: profile?.channel_thumbnail,
    inlineBrandLogo: attachments.length > 0,
  });

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [email], subject: `Sua conquista TubeX: ${achievement?.title || "novo marco"} 🏆`, html, ...(attachments.length ? { attachments } : {}) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return NextResponse.json({ error: result?.message || "email_send_failed" }, { status: 502 });

  if (ownerTest) {
    await supabaseAdmin.from("achievement_email_logs").insert({ user_id: user.id, email, kind: "test_achievement_email", status: "sent", provider_id: result?.id || null });
  }
  return NextResponse.json({ success: true, to: email, providerId: result?.id || null, achievement: achievement?.title || "Conquista TubeX", sample: !latest });
}
