import Brand from "./brand";
import type { Section } from "@/lib/dashboard/types";

const items = [
  ["dashboard", "Overview", "▦"], ["spikes", "Why / Spikes", "⚡"], ["meta", "Meta Ads Center", "◎"], ["google", "Google Ads Center", "G"],
  ["traffic", "Traffic Center", "↗"], ["cvr", "CVR & Geography", "⌁"], ["orderGeo", "Order Geography", "⌖"], ["air", "Air Quality", "≋"],
  ["checkout", "Checkout Funnel", "▽"], ["news", "News", "✧"], ["outlook", "Outlook & YoY", "◈"], ["shiprocket", "Shiprocket", "◇"],
  ["ga4", "GA4 Realtime", "◉"], ["insights", "Insights", "✦"], ["health", "Data health", "⊙"], ["salesChannels", "What counts", "₹"],
  ["maintenance", "Maintenance", "⚒"],
] as const satisfies ReadonlyArray<readonly [Section, string, string]>;

/**
 * A section missing from the list above is a compile error.
 *
 * This list is the only route to a screen, and it used to be a plain array —
 * so adding a Section updated the title map and the data-loading map, which
 * are Record<Section, …> and therefore checked, while the nav silently kept
 * its old twelve entries. Two finished screens shipped with no way to reach
 * them. Nothing failed; they were simply invisible.
 */
type Unreachable = Exclude<Section, (typeof items)[number][0]>;
const _everySectionIsReachable: Unreachable extends never ? true : Unreachable = true;
void _everySectionIsReachable;

export function Sidebar({ active, onSelect, open, onClose }: { active: Section; onSelect: (section: Section) => void; open: boolean; onClose: () => void }) {
  return <aside className={`sidebar ${open ? "open" : ""}`}>
    <div className="sidebar-brand"><Brand /><button onClick={onClose} aria-label="Close navigation">×</button></div>
    <nav>{items.map(([id, label, icon]) => <button key={id} className={active === id ? "active" : ""} onClick={() => { onSelect(id); onClose(); }}><i>{icon}</i><span>{label}</span>{id === "ga4" && <b>LIVE</b>}</button>)}</nav>
    <div className="sidebar-note"><span>DATA POLICY</span><strong>Shopify is official</strong><p>Online sales only — orders from the internal admin tool are excluded. Shiprocket tracks returns and RTO. GA4 measures sessions. Ad platforms measure spend.</p></div>
    <div className="sidebar-footer"><span>V2</span><p><strong>AIRTH Intelligence</strong><small>Private workspace</small></p></div>
  </aside>;
}

export default Sidebar;
