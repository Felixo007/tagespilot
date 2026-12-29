"use client";

import { useState } from "react";
import { useAuthActions, useConvexAuth } from "@convex-dev/auth/react";
import { useMutation } from "convex/react";

import { api } from "@/convex/_generated/api";
import { SignInCard } from "@/components/auth/sign-in-card";
import { Button } from "@/components/ui/button";
import { isLoopbackConvexUrl } from "@/lib/auth-mode";
import { pushDeviceKey, unsubscribeFromWebPush } from "@/lib/web-push";

export function AuthGate({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const { signOut } = useAuthActions();
  const revokePush = useMutation(api.push.revokeSubscription);
  const [signingOut, setSigningOut] = useState(false);
  const localDemo = isLoopbackConvexUrl(process.env.NEXT_PUBLIC_CONVEX_URL);

  if (localDemo) return children;
  if (isLoading) {
    return (
      <main className="grid min-h-dvh place-items-center bg-[var(--canvas)] px-4">
        <p className="font-mono text-xs font-semibold uppercase tracking-[0.16em] text-[var(--muted-strong)]">
          Sitzung wird geprüft …
        </p>
      </main>
    );
  }
  if (!isAuthenticated) return <SignInCard />;

  return (
    <>
      {children}
      <Button
        className="fixed right-4 top-4 z-[80] shadow-sm"
        variant="outline"
        size="sm"
        disabled={signingOut}
        onClick={async () => {
          setSigningOut(true);
          try {
            let backendRevoked = false;
            let browserUnsubscribed = false;
            try {
              await revokePush({
                userKey: "demo-user",
                deviceKey: pushDeviceKey(),
              });
              backendRevoked = true;
            } catch {
              // The browser unsubscribe below is the offline privacy fallback.
            }
            try {
              await unsubscribeFromWebPush();
              browserUnsubscribed = true;
            } catch {
              // A successful backend revocation is an equivalent privacy fence.
            }
            if (!backendRevoked && !browserUnsubscribed) {
              throw new Error(
                "Push konnte vor dem Abmelden nicht sicher getrennt werden.",
              );
            }
            await signOut();
          } finally {
            setSigningOut(false);
          }
        }}
      >
        {signingOut ? "Abmelden …" : "Abmelden"}
      </Button>
    </>
  );
}
