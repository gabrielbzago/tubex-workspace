export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getAuthenticatedUser } from "@/lib/tubex-backend";

/**
 * [rls users 2026-12-04] Salva os dados de recebimento do afiliado (CPF e PIX).
 *
 * Antes a página gravava direto na tabela users pelo navegador (chave anon). Isso exigia GRANT
 * de UPDATE para anon/authenticated, e com ele qualquer pessoa podia mudar plan, role, saldo etc.
 * Agora só o servidor grava, e só estes 3 campos, sempre na linha do usuário do token.
 * Nunca usa id ou e-mail vindos do corpo.
 */

const PIX_TYPES = new Set(["cpf", "email", "phone", "random"]);
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const ilikeExact = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function POST(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user?.id) return json({ error: "Sua sessão expirou. Entre novamente." }, 401);

  const body: any = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Dados inválidos." }, 400);

  // CPF: só dígitos. Vazio = apagar. 11 dígitos (CPF) ou 9 (NIF, a página em pt-PT pede "NIF/CPF").
  const cpfDigits = String(body.cpf ?? "").replace(/\D/g, "");
  if (cpfDigits && cpfDigits.length !== 11 && cpfDigits.length !== 9) return json({ error: "CPF inválido: use os 11 dígitos." }, 400);

  const rawType = String(body.pix_type ?? "").trim().toLowerCase();
  const pixType = rawType === "telefone" ? "phone" : rawType === "aleatoria" || rawType === "aleatória" ? "random" : rawType;
  if (pixType && !PIX_TYPES.has(pixType)) return json({ error: "Tipo de chave PIX inválido." }, 400);

  const pixKey = String(body.pix_key ?? "").trim();
  if (pixKey.length > 140) return json({ error: "Chave PIX muito longa (máximo 140 caracteres)." }, 400);

  const patch = { cpf: cpfDigits || null, pix_type: pixType || null, pix_key: pixKey || null };

  const byId = await supabaseAdmin.from("users").update(patch).eq("id", user.id).select("id");
  if (byId.error) {
    console.error("[Affiliate PIX] update by id:", byId.error.message);
    return json({ error: "Não foi possível salvar agora." }, 500);
  }
  if ((byId.data || []).length) return json({ success: true });

  const email = String(user.email || "").trim().toLowerCase();
  if (!email) return json({ error: "Perfil não encontrado." }, 404);
  const byEmail = await supabaseAdmin.from("users").update(patch).ilike("email", ilikeExact(email)).select("id");
  if (byEmail.error) {
    console.error("[Affiliate PIX] update by email:", byEmail.error.message);
    return json({ error: "Não foi possível salvar agora." }, 500);
  }
  if (!(byEmail.data || []).length) return json({ error: "Perfil não encontrado." }, 404);
  return json({ success: true });
}
