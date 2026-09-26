import Brand from "./brand";
import type { Section } from "@/lib/dashboard/types";

const items: Array<[Section, string, string]> = [
  ["dashboard", "Overview", "▦"], ["spikes", "Why / Spikes", "⚡"], ["meta", "Meta Ads Center", "◎"], ["google", "Google Ads Center", "G"],
  ["traffic", "Traffic Center", "↗"], ["cvr", "CVR & Geography", "⌁"], ["orderGeo", "Order Geography", "⌖"], ["shiprocket", "Shiprocket", "◇"],
  ["ga4", "GA4 Realtime", "◉"], ["insights", "Insights", "✦"], ["health", "Data health", "⊙"], ["maintenance", "Maintenance", "⚒"],
];

export function Sidebar({ active, onSelect, open, onClose }: { active: Section; onSelect: (section: Section) => void; open: boolean; onClose: () => void }) {
  return <aside className={`sidebar ${open ? "open" : ""}`}>
    <div className="sidebar-brand"><Brand /><button onClick={onClose} aria-label="Close navigation">×</button></div>
    <nav>{items.map(([id, label, icon]) => <button key={id} className={active === id ? "active" : ""} onClick={() => { onSelect(id); onClose(); }}><i>{icon}</i><span>{label}</span>{id === "ga4" && <b>LIVE</b>}</button>)}</nav>
    <div className="sidebar-note"><span>DATA POLICY</span><strong>Shiprocket is official</strong><p>Shopify validates sales. GA4 measures sessions. Ad platforms measure spend and attributed performance.</p></div>
    <div className="sidebar-footer"><span>V2</span><p><strong>AIRTH Intelligence</strong><small>Private workspace</small></p></div>
  </aside>;
}

export default Sidebar;
