"use client";
import { useEffect,useRef,useState } from "react";
import { supabase } from "@/lib/supabase";
import DashboardLayout from "@/components/dashboard-layout";
import LoginPage from "@/components/login-page";
import SessionRelogin from "@/components/session-relogin";
import { rememberGoogleTokens } from "@/lib/tubex-google-token-client";
import { RELOGIN_EVENT, resetReloginRequest, type ReloginReason } from "@/lib/tubex-session";
import { recordInitialDashboardOpen, recordWebLogin } from "@/lib/tubex-client-analytics";

/**
 * Sessão persistente: o Supabase renova o token sozinho e o Google é renovado no servidor.
 * Se a sessão cair sem a pessoa clicar em "Sair" (refresh token inválido), o dashboard (e o chat)
 * continua na tela e aparece só um aviso para entrar de novo, em vez de trocar tudo pelo login.
 */
/**
 * [fix canal de marca 2026-12-04] Canal de marca herda o plano do e-mail principal.
 * Conta principal: guarda um passe assinado pelo servidor neste navegador.
 * Canal de marca (...@pages.plusgoogle.com): manda o passe e o servidor vincula o
 * e-mail principal. O canal e a sessão continuam os do login; só o plano é herdado.
 */
const PRINCIPAL_KEY="tubex-principal-ticket";
const linkingDone=new Set<string>();
async function syncPrincipalLink(session:any){
  try{
    const token=session?.access_token;const email=String(session?.user?.email||"").toLowerCase();const uid=String(session?.user?.id||"");
    if(!token||!uid||linkingDone.has(uid))return;linkingDone.add(uid);
    const auth={Authorization:`Bearer ${token}`};
    // Canal de marca: e-mail técnico @pages.plusgoogle.com ou conta sem e-mail.
    const isBrand=!email.includes("@")||/@pages\.plusgoogle\.com$/i.test(email);
    if(!isBrand){
      const res=await fetch("/api/account/principal-link",{headers:auth,cache:"no-store",credentials:"include"});
      const data=await res.json().catch(()=>null);
      if(data?.ticket){try{localStorage.setItem(PRINCIPAL_KEY,data.ticket)}catch{};console.info("[TubeX] conta principal:",email)}else console.info("[TubeX] conta principal sem passe:",res.status,data)
      return;
    }
    // O passe também vai em cookie (o servidor lê); o localStorage é só reserva.
    let ticket="";try{ticket=localStorage.getItem(PRINCIPAL_KEY)||""}catch{}
    const res=await fetch("/api/account/principal-link",{method:"POST",headers:{...auth,"Content-Type":"application/json"},body:JSON.stringify({ticket}),cache:"no-store",credentials:"include"});
    const data=await res.json().catch(()=>null);
    console.info("[TubeX] canal de marca:",data?.linked?`plano herdado de ${data.email}`:`não vinculado (${data?.reason==="no_ticket"?"entre uma vez com o e-mail principal neste navegador":data?.reason||res.status})`);
    if(data?.reason==="invalid"||data?.reason==="expired"){try{localStorage.removeItem(PRINCIPAL_KEY)}catch{}}
    // Nunca recarregar a página aqui: no 1º login o token Google do canal escolhido
    // ainda está sendo salvo, e recarregar fazia o site abrir o canal anterior.
    // Só pede para o painel reler o plano.
    if(data?.linked&&data?.changed)window.dispatchEvent(new Event("tubex-plan-refresh"));
  }catch(error){console.warn("[TubeX] vínculo da conta principal falhou:",error)}
}

export default function AuthProvider(){
  const [session,setSession]=useState<any>(null);
  const [lastUser,setLastUser]=useState<any>(null);
  const [relogin,setRelogin]=useState<ReloginReason|null>(null);
  const [loading,setLoading]=useState(true);
  const hadSession=useRef(false);
  useEffect(()=>{
    let mounted=true;
    supabase.auth.getSession().then(({data})=>{if(mounted){setSession(data.session);if(data.session){hadSession.current=true;setLastUser(data.session.user)}setLoading(false);if(data.session){void Promise.resolve(rememberGoogleTokens(data.session)).catch(()=>{}).then(()=>syncPrincipalLink(data.session));if(sessionStorage.getItem("tubex-pending-google-login")==="1"){sessionStorage.removeItem("tubex-pending-google-login");void recordWebLogin(data.session)}void recordInitialDashboardOpen(data.session)}}});
    const {data}=supabase.auth.onAuthStateChange((event,next)=>{
      if(!mounted)return;
      if(next){hadSession.current=true;setSession(next);setLastUser(next.user);setRelogin(null);resetReloginRequest();void Promise.resolve(rememberGoogleTokens(next)).catch(()=>{}).then(()=>syncPrincipalLink(next));return}
      let intentional=false;try{intentional=sessionStorage.getItem("tubex-logging-out")==="1";sessionStorage.removeItem("tubex-logging-out")}catch{}
      setSession(null);
      // Caiu sozinho (refresh token inválido/revogado): mantém a tela e pede novo login.
      if(event==="SIGNED_OUT"&&hadSession.current&&!intentional)setRelogin("session");
      else{hadSession.current=false;setLastUser(null)}
    });
    const onRelogin=(e:Event)=>setRelogin(((e as CustomEvent).detail as ReloginReason)||"session");
    window.addEventListener(RELOGIN_EVENT,onRelogin);
    return()=>{mounted=false;data.subscription.unsubscribe();window.removeEventListener(RELOGIN_EVENT,onRelogin)};
  },[]);
  if(loading) return <div className="grid min-h-screen place-items-center bg-[var(--tx-bg)]"><div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--tx-border)] border-t-[var(--tx-accent)]"/></div>;
  const user=session?.user||(relogin?lastUser:null);
  if(!user) return <LoginPage/>;
  return <>
    <DashboardLayout user={user}/>
    {relogin&&<SessionRelogin email={String(user?.email||"")} reason={relogin} onEmailLogin={()=>{hadSession.current=false;setRelogin(null);setLastUser(null);setSession(null)}} onClose={session?.user?()=>{setRelogin(null);resetReloginRequest()}:undefined}/>}
  </>;
}
