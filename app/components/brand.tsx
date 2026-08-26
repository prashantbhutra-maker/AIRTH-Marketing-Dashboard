import Image from "next/image";

export default function Brand({ compact = false }: { compact?: boolean }) {
  return <div className={`brand ${compact ? "brand-compact" : ""}`}><Image src="/brand/airth-logo.png" alt="AIRTH" width={176} height={45} priority />{!compact && <span>MARKETING INTELLIGENCE</span>}</div>;
}
