import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { LogoutButton } from "@/components/LogoutButton";
import { getViewer } from "@/lib/session";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Delivery — доставка їжі з ресторанів Києва", template: "%s · Delivery" },
  description: "Замовляйте їжу з 40 ресторанів Києва з доставкою до дверей. Відстеження кур'єра на карті в реальному часі.",
  manifest: "/manifest.webmanifest",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#e4572e" };

const NAV: Record<string, { href: string; label: string }[]> = {
  customer: [{ href: "/", label: "Ресторани" }, { href: "/orders", label: "Мої замовлення" }],
  restaurant: [{ href: "/kitchen", label: "Кухня" }],
  courier: [{ href: "/courier", label: "Кур'єр" }],
  operator: [{ href: "/support", label: "Підтримка" }, { href: "/support/reports", label: "Звіти" }, { href: "/", label: "Ресторани" }],
};

const ROLE_LABEL: Record<string, string> = { customer: "Клієнт", restaurant: "Ресторан", courier: "Кур'єр", operator: "Оператор" };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const viewer = await getViewer();
  const nav = viewer ? NAV[viewer.role] ?? [] : [{ href: "/", label: "Ресторани" }];
  return (
    <html lang="uk">
      <body>
        <header className="header">
          <div className="container header-inner">
            <Link href="/" className="brand">
              <span className="brand-dot" /> Delivery
            </Link>
            <nav className="nav">
              {nav.map((n) => (
                <Link key={n.href} href={n.href}>
                  {n.label}
                </Link>
              ))}
            </nav>
            <div className="spacer" />
            {viewer ? (
              <>
                <span className="who" title={viewer.name}>
                  <span className="badge hide-mobile">{ROLE_LABEL[viewer.role]}</span> {viewer.name}
                </span>
                <LogoutButton />
              </>
            ) : (
              <Link href="/login" className="btn btn-primary btn-sm">
                Увійти
              </Link>
            )}
          </div>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
