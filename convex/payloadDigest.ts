type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

function canonicalize(value: unknown): CanonicalValue | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Ein Digest-Payload darf nur endliche Zahlen enthalten.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item) ?? null);
  }
  if (typeof value === "object") {
    const output: { [key: string]: CanonicalValue } = {};
    for (const key of Object.keys(value).sort()) {
      const child = canonicalize((value as Record<string, unknown>)[key]);
      if (child !== undefined) output[key] = child;
    }
    return output;
  }
  throw new TypeError("Ein Digest-Payload enthält einen nicht unterstützten Wert.");
}

export function canonicalPayloadBytes(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(canonicalize(value)));
}

export async function sha256CanonicalPayloadKey(
  value: unknown,
  maximumBytes: number,
  label: string,
) {
  const bytes = canonicalPayloadBytes(value);
  if (bytes.byteLength > maximumBytes) {
    throw new RangeError(
      `${label} überschreitet das Limit von ${maximumBytes} UTF-8-Bytes.`,
    );
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}
