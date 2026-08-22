import { redirect } from "next/navigation";
import { isAuthenticated } from "@/lib/auth";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await isAuthenticated()) redirect("/");
  const { error } = await searchParams;
  return (
    <main className="login-page">
      <section className="login-card">
        <div className="brand login-brand"><div className="mark">a</div><div><b>airth</b><span>MARKETING INTELLIGENCE</span></div></div>
        <p className="eyebrow">PRIVATE DASHBOARD</p>
        <h1>Marketing Command Center</h1>
        <p>Enter the dashboard password to continue.</p>
        <form action="/api/login" method="post">
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required autoFocus />
          {error && <div className="login-error">Incorrect password. Please try again.</div>}
          <button type="submit">Open dashboard</button>
        </form>
        <small>Access is limited to authorised AIRTH team members.</small>
      </section>
    </main>
  );
}
