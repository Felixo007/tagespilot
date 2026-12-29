import { describe, expect, it } from "vitest";

import {
  base64ToBytes,
  bytesToBase64,
  DAILY_BACKUP_FORMAT_VERSION,
  decryptBackup,
  encryptBackup,
  parseBackupKeyring,
} from "@/convex/backupCrypto";

const keyV1 = new Uint8Array(32).fill(17);
const keyV2 = new Uint8Array(32).fill(29);
const context = {
  userId: "user-1",
  backupDateKey: "2026-08-06",
  formatVersion: DAILY_BACKUP_FORMAT_VERSION,
};

function keyring(activeKeyVersion = "v2") {
  return parseBackupKeyring(
    JSON.stringify({
      v1: bytesToBase64(keyV1),
      v2: bytesToBase64(keyV2),
    }),
    activeKeyVersion,
  );
}

describe("verschlüsselte tägliche Backups", () => {
  it("kodiert beliebige Bytes ohne Verlust", () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it("stellt einen Snapshot mit der gespeicherten Key-Version wieder her", async () => {
    const plaintext = new TextEncoder().encode(
      JSON.stringify({ tasks: [{ title: "Mathe" }] }),
    );
    const encrypted = await encryptBackup(plaintext, context, keyring("v1"));
    expect(encrypted.ciphertext).not.toContain("Mathe");
    expect(encrypted.keyVersion).toBe("v1");

    const restored = await decryptBackup(encrypted, context, keyring("v2"));
    expect(new TextDecoder().decode(restored)).toBe(
      new TextDecoder().decode(plaintext),
    );
  });

  it("verwirft manipulierte Daten und vertauschte Metadaten", async () => {
    const encrypted = await encryptBackup(
      new TextEncoder().encode("privater Inhalt"),
      context,
      keyring(),
    );
    const tampered = {
      ...encrypted,
      ciphertext:
        (encrypted.ciphertext[0] === "A" ? "B" : "A") +
        encrypted.ciphertext.slice(1),
    };
    await expect(decryptBackup(tampered, context, keyring())).rejects.toThrow();
    await expect(
      decryptBackup(
        encrypted,
        { ...context, backupDateKey: "2026-08-07" },
        keyring(),
      ),
    ).rejects.toThrow();
  });

  it("weist fehlende oder falsch lange Schlüssel zurück", () => {
    expect(() => parseBackupKeyring("{}", "v1")).toThrow();
    expect(() =>
      parseBackupKeyring(
        JSON.stringify({ v1: bytesToBase64(new Uint8Array(16)) }),
        "v1",
      ),
    ).toThrow(/256 Bit/);
  });
});
