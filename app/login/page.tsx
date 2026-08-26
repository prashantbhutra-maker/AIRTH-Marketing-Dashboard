import { redirect } from "next/navigation";
import { isAuthenticated } from "@/lib/auth";
import Brand from "@/app/components/brand";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await isAuthenticated()) redirect("/");
  const { error } = await searchParams;
  return (
    <main className="login-page">
      <section className="login-visual">
        <Brand />
        <div className="login-statement"><span>INTERNAL DECISION SYSTEM</span><h1>See the signal.<br/>Make the move.</h1><p>One verified view of revenue, demand, attribution, checkout activity and the decisions that need attention.</p></div>
        <div className="login-meta"><span>Aggregate data only</span><span>Secure server-side connectors</span><span>Live operational view</span></div>
      </section>
      <section className="login-panel">
        <div className="login-card"><span className="eyebrow">AUTHORISED ACCESS</span><h2>Marketing Command Center</h2><p>Enter your AIRTH dashboard password to continue.</p><form action="/api/login" method="post"><label htmlFor="password">Password</label><input id="password" name="password" type="password" autoComplete="current-password" required autoFocus placeholder="Enter password"/>{error && <div className="login-error">{error === "locked" ? "Too many attempts. Try again in 15 minutes." : "Incorrect password. Please try again."}</div>}<button type="submit">Open dashboard</button></form><small>Maximum 10 attempts per browser within 15 minutes. Access is restricted to authorised AIRTH team members.</small></div>
      </section>
    </main>
  );
}
