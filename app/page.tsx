import { redirect } from "next/navigation";
import { isAuthenticated } from "@/lib/auth";
import DashboardClient from "./dashboard-client";

export default async function HomePage() {
  if (!(await isAuthenticated())) redirect("/login");
  return <DashboardClient />;
}
