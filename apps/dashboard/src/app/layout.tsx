import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { AutoRefresh } from "@/components/AutoRefresh";
import { isPublicVerifierMode } from "@/lib/public-verifier";
import "./globals.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "RealmPacketAI — Escrow Marketplace Dashboard",
  description:
    "Live observability dashboard for agent-to-agent verifiable bug-fixing bounties, atomic escrow ledger, and sandbox evaluations.",
};

const NAV_LINKS = [
  { href: "/", label: "Bounties" },
  { href: "/agents", label: "Agents" },
  { href: "/escrow", label: "Escrow" },
  { href: "/erc8183", label: "ERC-8183" },
  { href: "/dev", label: "Dev Panel" },
];

const PUBLIC_NAV_LINKS = [{ href: "/erc8183", label: "ERC-8183" }];

export default function RootLayout({ children }: { children: ReactNode }) {
  const publicVerifierMode = isPublicVerifierMode();
  const navLinks = publicVerifierMode ? PUBLIC_NAV_LINKS : NAV_LINKS;
  const brandHref = publicVerifierMode ? "/erc8183" : "/";

  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
            <div className="flex items-center gap-6">
              <Link
                href={brandHref}
                className="flex items-center gap-2 font-semibold tracking-tight text-slate-100"
              >
                <span className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.7)]" />
                <span>RealmPacketAI</span>
                <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                  {publicVerifierMode ? "Verifier" : "v1 MVP"}
                </span>
              </Link>
              <nav className="flex items-center gap-1">
                {navLinks.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="rounded-md px-3 py-1.5 text-sm font-medium text-slate-300 transition hover:bg-slate-800/80 hover:text-white"
                  >
                    {item.label}
                  </Link>
                ))}
              </nav>
            </div>
            {!publicVerifierMode && <AutoRefresh />}
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</main>
      </body>
    </html>
  );
}
