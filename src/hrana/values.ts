import { ProtocolError, type Value } from "./proto";

export type SqlParam = string | number | ArrayBuffer | null;

function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64Decode(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Hrana value -> parameter for DO `sql.exec()`. */
export function decodeValue(v: Value | undefined | null): SqlParam {
  if (!v) return null;
  switch (v.type) {
    case "null":
      return null;
    case "integer": {
      const n = Number(v.value);
      if (!Number.isSafeInteger(n)) {
        throw new ProtocolError(
          `Integer ${v.value} is outside the 53-bit range this server can bind`,
          "VALUE_OUT_OF_RANGE",
        );
      }
      return n;
    }
    case "float":
      return Number(v.value);
    case "text":
      return v.value;
    case "blob": {
      const bytes = base64Decode(v.base64);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }
    default:
      throw new ProtocolError(`Unknown value type ${(v as { type: string }).type}`, "HRANA_PROTO_ERROR");
  }
}

/** Value returned by DO `sql.exec()` -> Hrana value. */
export function encodeValue(x: unknown): Value {
  if (x === null || x === undefined) return { type: "null" };
  if (typeof x === "bigint") return { type: "integer", value: x.toString() };
  if (typeof x === "number") {
    // The DO API returns JS numbers for both INTEGER and REAL; integral
    // values are reported as integers (see README: known gaps).
    return Number.isInteger(x) ? { type: "integer", value: String(x) } : { type: "float", value: x };
  }
  if (typeof x === "string") return { type: "text", value: x };
  if (x instanceof ArrayBuffer) return { type: "blob", base64: base64Encode(new Uint8Array(x)) };
  if (ArrayBuffer.isView(x)) {
    return { type: "blob", base64: base64Encode(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)) };
  }
  return { type: "text", value: String(x) };
}
