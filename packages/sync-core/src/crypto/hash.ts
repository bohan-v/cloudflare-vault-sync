import { toArrayBufferBytes } from "./bytes.js";

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBufferBytes(data));
  return new Uint8Array(digest);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digestBytes = await sha256Bytes(data);
  let hex = "";
  for (let i = 0; i < digestBytes.byteLength; i += 1) {
    hex += (digestBytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}
