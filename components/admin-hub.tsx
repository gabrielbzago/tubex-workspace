"use client";
import { useEffect, useState } from "react";
import AdminAnalytics from "./admin-analytics";
import AdminSubscriberBehavior from "./admin-subscriber-behavior";
import AdminAffiliates from "./admin-affiliates";
import CancellationAdmin from "./cancellation-center";
import AdminEmailCampaigns from "./admin-email-campaigns";
import AdminUserSearch from "./admin-user-search";
import AdminFeedback from "./admin-feedback";

type Sub = "analytics" | "subscribers" | "usage" | "cancellations" | "affiliates" | "emails" | "feedback";
const TABS: [Sub, string][] = [["analytics", "Analytics"], ["subscribers", "Assinantes"], ["usage", "Uso (free)"], ["cancellations", "Cancelamentos"], ["feedback", "Feedback"], ["affiliates", "Afiliados"], ["emails", "E-mails"]];
export default function AdminHub({ initial = "analytics", onChange }: { initial?: Sub; onChange?: (s: Sub) => void }) {
  const [sub, setSubState] = useState<Sub>(initial);
  const [subscriberLookup, setSubscriberLookup] = useState<{ accountKey: string } | null>(null);
  const setSub = (s: Sub) => { setSubState(s); onChange?.(s); };
  useEffect(() => {
    const openSubscriber = (event: Event) => {
      const detail = (event as CustomEvent<{ accountKey?: string }>).detail;
      if (!detail?.accountKey) return;
      setSubscriberLookup({ accountKey: detail.accountKey });
      setSub("subscribers");
    };
    window.addEventListener("tubex-admin-open-subscriber", openSubscriber);
    return () => window.removeEventListener("tubex-admin-open-subscriber", openSubscriber);
  }, [onChange]);
  return (
    <div className="space-y-5">
      <nav className="tx-tabs" role="tablist" aria-label="Administração">
        {TABS.map(([id, label]) => <button key={id} role="tab" aria-selected={sub === id} className={sub === id ? "is-active" : ""} onClick={() => setSub(id)}>{label}</button>)}
      </nav>
      {(sub === "analytics" || sub === "subscribers" || sub === "usage") && <AdminUserSearch/>}
      <div className="tx-fade-in" key={sub}>
        {sub === "analytics" && <AdminAnalytics />}
        {sub === "subscribers" && <AdminSubscriberBehavior selectedAccountKey={subscriberLookup?.accountKey} />}
        {sub === "usage" && <AdminSubscriberBehavior segment="free" />}
        {sub === "cancellations" && <CancellationAdmin />}
        {sub === "affiliates" && <AdminAffiliates />}
        {sub === "emails" && <AdminEmailCampaigns />}
        {sub === "feedback" && <AdminFeedback />}
      </div>
    </div>
  );
}
