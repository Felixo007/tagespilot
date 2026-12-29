export const DAILY_BACKUP_ALGORITHM = "AES-256-GCM" as const;
export const DAILY_BACKUP_FORMAT_VERSION = 1;

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export type BackupContext = {
  userId: string;
  backupDateKey: string;
  formatVersion: number;
};

export type BackupKeyring = {
  activeKeyVersion: string;
  keys: Map<string, Uint8Array>;
};

export type EncryptedBackup = {
  algorithm: typeof DAILY_BACKUP_ALGORITHM;
  keyVersion: string;
  iv: string;
  ciphertext: string;
};

function assertKeyVersion(value: string) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
    throw new TypeError("Die Backup-Schlüsselversion ist ungültig.");
  }
  return value;
}

export function bytesToBase64(bytes: Uint8Array) {
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const chunk = (first << 16) | (second << 8) | third;
    output += BASE64_ALPHABET[(chunk >>> 18) & 63];
    output += BASE64_ALPHABET[(chunk >>> 12) & 63];
    output +=
      index + 1 < bytes.length ? BASE64_ALPHABET[(chunk >>> 6) & 63] : "=";
    output += index + 2 < bytes.length ? BASE64_ALPHABET[chunk & 63] : "=";
  }
  return output;
}

export function base64ToBytes(value: string) {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new TypeError("Backup-Schlüssel ist nicht gültig Base64-kodiert.");
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  let outputIndex = 0;
  for (let index = 0; index < value.length; index += 4) {
    const sextets = [
      BASE64_ALPHABET.indexOf(value[index]!),
      BASE64_ALPHABET.indexOf(value[index + 1]!),
      value[index + 2] === "="
        ? 0
        : BASE64_ALPHABET.indexOf(value[index + 2]!),
      value[index + 3] === "="
        ? 0
        : BASE64_ALPHABET.indexOf(value[index + 3]!),
    ];
    if (sextets.some((sextet) => sextet < 0)) {
      throw new TypeError("Backup-Schlüssel ist nicht gültig Base64-kodiert.");
    }
    const chunk =
      (sextets[0]! << 18) |
      (sextets[1]! << 12) |
      (sextets[2]! << 6) |
      sextets[3]!;
    if (outputIndex < bytes.length) bytes[outputIndex++] = chunk >>> 16;
    if (outputIndex < bytes.length) bytes[outputIndex++] = (chunk >>> 8) & 255;
    if (outputIndex < bytes.length) bytes[outputIndex++] = chunk & 255;
  }
  return bytes;
}

export function parseBackupKeyring(
  serializedKeyring: string,
  activeKeyVersion: string,
): BackupKeyring {
  const normalizedActiveVersion = assertKeyVersion(activeKeyVersion);
  let parsed: unknown;
  try {
    parsed = JSON.parse(serializedKeyring);
  } catch {
    throw new TypeError("Das Backup-Keyring ist kein gültiges JSON-Objekt.");
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new TypeError("Das Backup-Keyring muss ein JSON-Objekt sein.");
  }
  const keys = new Map<string, Uint8Array>();
  for (const [version, encodedKey] of Object.entries(parsed)) {
    const normalizedVersion = assertKeyVersion(version);
    if (typeof encodedKey !== "string") {
      throw new TypeError("Jeder Backup-Schlüssel muss Base64-kodiert sein.");
    }
    const key = base64ToBytes(encodedKey);
    if (key.byteLength !== AES_KEY_BYTES) {
      throw new TypeError("Jeder Backup-Schlüssel muss genau 256 Bit lang sein.");
    }
    keys.set(normalizedVersion, key);
  }
  if (!keys.has(normalizedActiveVersion)) {
    throw new TypeError("Die aktive Backup-Schlüsselversion fehlt im Keyring.");
  }
  return { activeKeyVersion: normalizedActiveVersion, keys };
}

function additionalData(context: BackupContext, keyVersion: string) {
  return new TextEncoder().encode(
    [
      "tagespilot-daily-backup",
      String(context.formatVersion),
      keyVersion,
      context.userId,
      context.backupDateKey,
    ].join("\n"),
  );
}

function toArrayBuffer(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function importAesKey(rawKey: Uint8Array) {
  return await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(rawKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptBackup(
  plaintext: Uint8Array,
  context: BackupContext,
  keyring: BackupKeyring,
): Promise<EncryptedBackup> {
  const rawKey = keyring.keys.get(keyring.activeKeyVersion);
  if (rawKey === undefined) {
    throw new TypeError("Der aktive Backup-Schlüssel fehlt.");
  }
  const iv = crypto.getRandomValues(new Uint8Array(GCM_IV_BYTES));
  const key = await importAesKey(rawKey);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: additionalData(context, keyring.activeKeyVersion),
      tagLength: 128,
    },
    key,
    toArrayBuffer(plaintext),
  );
  return {
    algorithm: DAILY_BACKUP_ALGORITHM,
    keyVersion: keyring.activeKeyVersion,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

export async function decryptBackup(
  encrypted: EncryptedBackup,
  context: BackupContext,
  keyring: Pick<BackupKeyring, "keys">,
) {
  if (encrypted.algorithm !== DAILY_BACKUP_ALGORITHM) {
    throw new TypeError("Der Backup-Algorithmus wird nicht unterstützt.");
  }
  const rawKey = keyring.keys.get(assertKeyVersion(encrypted.keyVersion));
  if (rawKey === undefined) {
    throw new TypeError("Die benötigte Backup-Schlüsselversion fehlt.");
  }
  const iv = base64ToBytes(encrypted.iv);
  if (iv.byteLength !== GCM_IV_BYTES) {
    throw new TypeError("Der Backup-IV muss genau 96 Bit lang sein.");
  }
  const key = await importAesKey(rawKey);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: additionalData(context, encrypted.keyVersion),
      tagLength: 128,
    },
    key,
    toArrayBuffer(base64ToBytes(encrypted.ciphertext)),
  );
  return new Uint8Array(plaintext);
}
