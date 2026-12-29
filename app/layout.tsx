import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Schibsted_Grotesk } from "next/font/google";
import { Providers } from "@/app/providers";
import "./globals.css";

const schibsted = Schibsted_Grotesk({
  variable: "--font-schibsted",
  subsets: ["latin"],
  display: "swap",
});

const jetBrains = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "TagesPilot – Dein Tag. Klar im Blick.",
  description:
    "Offline-fähiger Tagesplaner für Aufgaben und einen sicheren Mock-WebUntis-Stundenplan.",
  applicationName: "TagesPilot",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/tagespilot-icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/tagespilot-icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/tagespilot-icon-192.png",
  },
  appleWebApp: {
    capable: true,
    title: "TagesPilot",
    statusBarStyle: "default",
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F4F2ED" },
    { media: "(prefers-color-scheme: dark)", color: "#131417" },
  ],
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="de"
      suppressHydrationWarning
      className={`${schibsted.variable} ${jetBrains.variable}`}
    >
      <body>
        <a
          href="#main-content"
          className="fixed left-3 top-3 z-[100] -translate-y-24 rounded-lg bg-[var(--ink-surface)] px-4 py-3 text-sm font-semibold text-white focus:translate-y-0"
        >
          Zum Inhalt springen
        </a>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
