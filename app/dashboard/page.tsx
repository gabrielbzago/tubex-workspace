"use client";
import AuthProvider from "@/components/auth-provider";

/**
 * /dashboard usa o MESMO AuthProvider da página inicial.
 *
 * Antes esta página montava o DashboardLayout direto, sem o AuthProvider. Como todo login com
 * Google volta para /dashboard, o site nunca guardava o refresh token do Google depois do login
 * (rememberGoogleTokens), não ouvia a sessão cair e o aviso "Entrar novamente" não abria.
 * Resultado: ~1h depois do login o acesso ao canal "caía" e pedia login de novo.
 */
export default function DashboardPage() {
  return <AuthProvider />;
}
