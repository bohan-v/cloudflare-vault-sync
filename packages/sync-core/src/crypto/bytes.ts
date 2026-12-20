const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function utf8Encode(text: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(textEncoder.encode(text));
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(toArrayBufferBytes(bytes));
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  let i = 0;
  while (i + 3 <= len) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out +=
      (BASE64URL_ALPHABET[(triple >>> 18) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(triple >>> 12) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(triple >>> 6) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[triple & 0x3f] ?? "");
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = bytes[i] ?? 0;
    out +=
      (BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f] ?? "") + (BASE64URL_ALPHABET[(b0 & 0x03) << 4] ?? "");
  } else if (rem === 2) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const pair = (b0 << 8) | b1;
    out +=
      (BASE64URL_ALPHABET[(pair >>> 10) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(pair >>> 4) & 0x3f] ?? "") +
      (BASE64URL_ALPHABET[(pair & 0x0f) << 2] ?? "");
  }
  return out;
}

function readSextet(input: string, index: number): number {
  const code = input.charCodeAt(index);
  const value = code < 128 ? (BASE64URL_LOOKUP[code] ?? -1) : -1;
  if (value < 0) {
    throw new Error(`Invalid base64url character at index ${index}`);
  }
  return value;
}

function stripBase64UrlPadding(encoded: string): string {
  if (!encoded.includes("=")) {
    return encoded;
  }
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9\-_]+={1,2}$/.test(encoded)) {
    throw new Error("Invalid base64url padding");
  }
  return encoded.replace(/=+$/, "");
}

export function decodeBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  const clean = stripBase64UrlPadding(encoded);
  const rem = clean.length % 4;
  if (rem === 1) {
    throw new Error("Invalid base64url length");
  }
  const fullGroups = Math.floor(clean.length / 4);
  const extraBytes = rem === 2 ? 1 : rem === 3 ? 2 : 0;
  const output = new Uint8Array(fullGroups * 3 + extraBytes);
  let outOffset = 0;

  for (let g = 0; g < fullGroups; g += 1) {
    const base = g * 4;
    const triple =
      (readSextet(clean, base) << 18) |
      (readSextet(clean, base + 1) << 12) |
      (readSextet(clean, base + 2) << 6) |
      readSextet(clean, base + 3);
    output[outOffset] = (triple >>> 16) & 0xff;
    output[outOffset + 1] = (triple >>> 8) & 0xff;
    output[outOffset + 2] = triple & 0xff;
    outOffset += 3;
  }

  const tail = fullGroups * 4;
  if (rem === 2) {
    const s0 = readSextet(clean, tail);
    const s1 = readSextet(clean, tail + 1);
    if ((s1 & 0x0f) !== 0) {
      throw new Error("Non-canonical base64url trailing bits");
    }
    output[outOffset] = (s0 << 2) | (s1 >>> 4);
  } else if (rem === 3) {
    const s0 = readSextet(clean, tail);
    const s1 = readSextet(clean, tail + 1);
    const s2 = readSextet(clean, tail + 2);
    if ((s2 & 0x03) !== 0) {
      throw new Error("Non-canonical base64url trailing bits");
    }
    output[outOffset] = (s0 << 2) | (s1 >>> 4);
    output[outOffset + 1] = ((s1 & 0x0f) << 4) | (s2 >>> 2);
  }
  return output;
}

export function encodeUint32BE(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`Expected uint32 integer, got ${value}`);
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

export function encodeUint64BE(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Expected non-negative safe integer, got ${value}`);
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
  return bytes;
}

export function encodeCanonicalAad(
  domain: string,
  fields: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  const domainBytes = utf8Encode(domain);
  let totalBytes = 4 + domainBytes.byteLength + 4;
  for (const field of fields) {
    totalBytes += 4 + field.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let offset = 0;

  view.setUint32(offset, domainBytes.byteLength, false);
  offset += 4;
  out.set(domainBytes, offset);
  offset += domainBytes.byteLength;

  view.setUint32(offset, fields.length, false);
  offset += 4;

  for (const field of fields) {
    view.setUint32(offset, field.byteLength, false);
    offset += 4;
    out.set(field, offset);
    offset += field.byteLength;
  }
  return out;
}
