"use client";

import { useState, useSyncExternalStore } from "react";
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { useAuthActions } from "@convex-dev/auth/react";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/types";
import { KeyRound, ShieldCheck } from "lucide-react";
import { useAction } from "convex/react";

import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";

function readablePasskeyError(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "Der Passkey-Dialog wurde abgebrochen oder ist abgelaufen.";
  }
  if (error instanceof Error) {
    if (/already|bereits|registriert/i.test(error.message)) {
      return "Für diese E-Mail ist bereits ein Konto registriert.";
    }
    if (/SITE_URL|HTTPS|freigeschaltet/i.test(error.message)) {
      return "Passkeys sind auf diesem Server noch nicht freigeschaltet.";
    }
  }
  return "Die Passkey-Anfrage ist fehlgeschlagen. Bitte versuche es erneut.";
}

export function SignInCard() {
  const { signIn } = useAuthActions();
  const beginRegistration = useAction(api.passkeys.beginRegistration);
  const beginAuthentication = useAction(api.passkeys.beginAuthentication);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [pending, setPending] = useState<"login" | "register">();
  const [error, setError] = useState<string>();
  const supported = useSyncExternalStore(
    () => () => undefined,
    browserSupportsWebAuthn,
    () => true,
  );

  async function authenticate() {
    setError(undefined);
    setPending("login");
    try {
      const request = await beginAuthentication({ email });
      const response = await startAuthentication(
        JSON.parse(request.optionsJson) as PublicKeyCredentialRequestOptionsJSON,
      );
      const result = await signIn("passkey", {
        flow: "authenticate",
        challengeId: request.challengeId,
        responseJson: JSON.stringify(response),
      });
      if (!result.signingIn) throw new Error("Passkey-Anmeldung wurde abgelehnt.");
    } catch (caught) {
      setError(readablePasskeyError(caught));
    } finally {
      setPending(undefined);
    }
  }

  async function register() {
    setError(undefined);
    setPending("register");
    try {
      const request = await beginRegistration({ email, displayName });
      const response = await startRegistration(
        JSON.parse(request.optionsJson) as PublicKeyCredentialCreationOptionsJSON,
      );
      const result = await signIn("passkey", {
        flow: "register",
        challengeId: request.challengeId,
        responseJson: JSON.stringify(response),
      });
      if (!result.signingIn) throw new Error("Passkey-Konto wurde nicht erstellt.");
    } catch (caught) {
      setError(readablePasskeyError(caught));
    } finally {
      setPending(undefined);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--canvas)] px-4 py-10">
      <section
        aria-labelledby="signin-title"
        className="w-full max-w-md rounded-[28px] border border-[var(--border-strong)] bg-[var(--card)] p-6 shadow-[0_24px_70px_rgba(22,24,28,.14)] sm:p-8"
      >
        <div className="mb-7 flex items-center gap-3">
          <span className="grid size-12 place-items-center rounded-2xl bg-[var(--green)] text-white">
            <ShieldCheck aria-hidden="true" className="size-6" />
          </span>
          <div>
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--green)]">
              TagesPilot
            </p>
            <h1 id="signin-title" className="text-2xl font-bold tracking-tight">
              Sicher in deinen Tag
            </h1>
          </div>
        </div>

        <p className="mb-6 text-sm leading-6 text-[var(--muted-strong)]">
          Dein Passkey bleibt auf deinem Gerät. Fingerabdruck, Gesichtserkennung
          oder Geräte-PIN bestätigen die Anmeldung.
        </p>

        <label className="mb-5 block text-sm font-semibold">
          E-Mail
          <input
            className="mt-2 h-12 w-full rounded-[13px] border border-[var(--border-strong)] bg-[var(--input)] px-4 font-normal outline-none focus:ring-3 focus:ring-[var(--focus)]"
            type="email"
            autoComplete="username webauthn"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={pending !== undefined}
            required
          />
        </label>

        <Button
          className="w-full"
          onClick={authenticate}
          disabled={!supported || pending !== undefined || email.trim() === ""}
        >
          <KeyRound aria-hidden="true" className="size-4" />
          {pending === "login" ? "Passkey wird geprüft …" : "Mit Passkey anmelden"}
        </Button>

        <div className="my-7 flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.14em] text-[var(--muted)]">
          <span className="h-px flex-1 bg-[var(--border-strong)]" />
          Neues Konto
          <span className="h-px flex-1 bg-[var(--border-strong)]" />
        </div>

        <label className="mb-5 block text-sm font-semibold">
          Anzeigename
          <input
            className="mt-2 h-12 w-full rounded-[13px] border border-[var(--border-strong)] bg-[var(--input)] px-4 font-normal outline-none focus:ring-3 focus:ring-[var(--focus)]"
            type="text"
            autoComplete="name"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            disabled={pending !== undefined}
            minLength={2}
            maxLength={80}
          />
        </label>

        <Button
          className="w-full"
          variant="outline"
          onClick={register}
          disabled={
            !supported ||
            pending !== undefined ||
            email.trim() === "" ||
            displayName.trim().length < 2
          }
        >
          {pending === "register" ? "Passkey wird erstellt …" : "Konto mit Passkey erstellen"}
        </Button>

        {!supported ? (
          <p className="mt-5 rounded-xl bg-[var(--cancel-soft)] p-3 text-sm text-[var(--cancel)]" role="alert">
            Dieser Browser unterstützt keine WebAuthn-Passkeys.
          </p>
        ) : null}
        {error ? (
          <p className="mt-5 rounded-xl bg-[var(--cancel-soft)] p-3 text-sm text-[var(--cancel)]" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </main>
  );
}
