"use client";

import { useEffect } from "react";
import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { ConvexReactClient } from "convex/react";

import { AuthGate } from "@/components/auth/auth-gate";

const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
if (!convexUrl) {
  throw new Error("NEXT_PUBLIC_CONVEX_URL muss gesetzt sein.");
}
const convex = new ConvexReactClient(convexUrl);

export function Providers({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const saved = localStorage.getItem("tagespilot-theme");
    const useDark =
      saved === "dark" ||
      (saved === null && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", useDark);

    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // Die App bleibt ohne Service Worker funktionsfähig; der Status ist im UI sichtbar.
      });
    }
  }, []);

  return (
    <ConvexAuthProvider client={convex}>
      <AuthGate>{children}</AuthGate>
    </ConvexAuthProvider>
  );
}
