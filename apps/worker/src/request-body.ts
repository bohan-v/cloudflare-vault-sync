const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type BinaryBodyReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "too_large" | "invalid_length" | "read_error" };

export async function readBoundedBinaryBody(
  request: Request,
  maxBytes: number,
): Promise<BinaryBodyReadResult> {
  const declaredLen = request.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || !Number.isInteger(parsedLen) || parsedLen < 0) {
      return { ok: false, reason: "invalid_length" };
    }
    if (parsedLen > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "read_error" };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const result = await readBoundedBinaryBody(request, maxBytes);
  if (!result.ok) {
    return null;
  }
  return utf8Decoder.decode(result.bytes);
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buf =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.byteLength; i += 1) {
    hex += (view[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export async function sha256HexString(text: string): Promise<string> {
  return sha256HexBytes(utf8Encoder.encode(text));
}

export function constantTimeEqualStrings(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export function randomBase64UrlToken(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let out = "";
  let i = 0;
  while (i + 3 <= bytes.byteLength) {
    const triple = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out +=
      (BASE64URL_ALPHABET[(triple >>> 18) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(triple >>> 12) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(triple >>> 6) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[triple & 0x3f] ?? "");
    i += 3;
  }
  const rem = bytes.byteLength - i;
  if (rem === 1) {
    const b0 = bytes[i] ?? 0;
    out +=
      (BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f] ?? "") + (BASE64URL_ALPHABET[(b0 & 0x03) << 4] ?? "");
  } else if (rem === 2) {
    const pair = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    out +=
      (BASE64URL_ALPHABET[(pair >>> 10) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(pair >>> 4) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(pair & 0x0f) << 2] ?? "");
  }
  return out;
}
