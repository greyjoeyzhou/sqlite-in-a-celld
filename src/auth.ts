// Per-database tokens: "<dbId>.<secret>". The database's Durable Object stores
// only the SHA-256 of the token, so a leaked bucket does not leak tokens.

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomString(len: number, alphabet = ID_ALPHABET): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = "";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

export function newDatabaseId(): string {
  return "db_" + randomString(16);
}

export function isDatabaseId(s: string): boolean {
  return /^db_[a-z0-9]{16}$/.test(s);
}

export function newToken(dbId: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${dbId}.${secret}`;
}

/** Database id embedded in a token, if it looks like one of ours. */
export function tokenDatabaseId(token: string | null | undefined): string | null {
  if (!token) return null;
  const id = token.split(".", 1)[0];
  return isDatabaseId(id) ? id : null;
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two equal-length hex strings. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}
