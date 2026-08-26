import type { Metadata } from "next";
import "./globals.css";
export const metadata:Metadata={title:"AIRTH — Marketing Command Center",description:"AIRTH's private marketing decision and live performance system."};
export default function RootLayout({children}:{children:React.ReactNode}){return <html lang="en"><body>{children}</body></html>}
