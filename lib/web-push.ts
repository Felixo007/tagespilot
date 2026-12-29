export type PushRegistration = {
  deviceKey: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

function base64UrlToUint8Array(value: string) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replaceAll("-", "+").replaceAll("_", "/");
  const raw = window.atob(base64);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}

export function pushDeviceKey() {
  const storageKey = "tagespilot-push-device-key";
  const existing = localStorage.getItem(storageKey);
  if (existing) return existing;
  const value = crypto.randomUUID();
  localStorage.setItem(storageKey, value);
  return value;
}

export async function subscribeToWebPush(
  applicationServerKey: string,
): Promise<PushRegistration> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    throw new Error("Web-Push wird von diesem Browser nicht unterstützt.");
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error("Die Benachrichtigungsberechtigung wurde nicht erteilt.");
  }
  const registration = await navigator.serviceWorker.register("/sw.js");
  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(applicationServerKey),
    }));
  const p256dh = subscription.getKey("p256dh");
  const auth = subscription.getKey("auth");
  if (!p256dh || !auth) {
    throw new Error("Der Browser hat unvollständige Push-Schlüssel geliefert.");
  }
  const encode = (buffer: ArrayBuffer) =>
    window
      .btoa(String.fromCharCode(...new Uint8Array(buffer)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "");
  return {
    deviceKey: pushDeviceKey(),
    endpoint: subscription.endpoint,
    p256dh: encode(p256dh),
    auth: encode(auth),
  };
}

export async function unsubscribeFromWebPush() {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  await subscription?.unsubscribe();
}
