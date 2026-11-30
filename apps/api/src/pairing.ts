// One-time QR pairing codes. The raw code and any issued device token are never logged.
// Codes are stored as sha256 hashes, expire in 5 minutes, and can be used once.
import type Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isLoopbackAddress, parseBindHosts } from "./device-auth.js";

export const PAIR_TTL_MS = 5 * 60 * 1000;
/** 8 unambiguous chars (no 0/O/1/I). 32^8 is enough for a 5-minute, single-use, rate-limited code. */
export const PAIR_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIR_CODE_LENGTH = 8;
export const PAIR_MAX_FAILURES = 5;
export const PAIR_LOCKOUT_MS = 15 * 60 * 1000;

export function normalizePairingCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function randomPairingCode(): string {
  const bytes = randomBytes(PAIR_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) out += PAIR_CODE_ALPHABET[bytes[i]! % PAIR_CODE_ALPHABET.length]!;
  return out;
}

export function hashPairingCode(code: string): string {
  return createHash("sha256").update(normalizePairingCode(code), "utf8").digest("hex");
}

/** Additive: create the table iff missing. Never drops or rewrites existing tables. */
export function ensurePairingTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS pairing_codes (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    issued_token_id TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS pairing_codes_hash ON pairing_codes(code_hash)`);
}

export function publicBaseUrl(bindEnv = process.env.SECOND_BRAIN_BIND, port = process.env.PORT ?? "3333"): string {
  const hosts = parseBindHosts(bindEnv);
  const host = hosts.find(h => !isLoopbackAddress(h)) ?? "100.68.244.26";
  return `http://${host}:${port}`;
}

export type TokenIssuer = { issue(name: string): { id: string; token: string; token_hash: string } };

export function createPairingStore(db: Database.Database, now = () => Date.now()) {
  ensurePairingTables(db);
  return {
    start(): { code: string; expiresAt: number } {
      const code = randomPairingCode();
      const code_hash = hashPairingCode(code);
      const created = now();
      const expiresAt = created + PAIR_TTL_MS;
      db.prepare(`INSERT INTO pairing_codes (id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)`).run(randomUUID(), code_hash, created, expiresAt);
      return { code, expiresAt };
    },
    complete(code: string, name: string, tokens: TokenIssuer):
      | { ok: true; token: string; id: string; name: string }
      | { ok: false } {
      const hash = hashPairingCode(code);
      const t = now();
      const run = db.transaction(() => {
        const row = db.prepare(`SELECT id, expires_at, used_at FROM pairing_codes WHERE code_hash = ?`).get(hash) as
          { id: string; expires_at: number; used_at: number | null } | undefined;
        if (!row || row.used_at != null || row.expires_at <= t) return { ok: false as const };
        const issued = tokens.issue(name);
        const upd = db.prepare(`UPDATE pairing_codes SET used_at = ?, issued_token_id = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?`).run(t, issued.id, row.id, t);
        if (upd.changes !== 1) return { ok: false as const };
        return { ok: true as const, token: issued.token, id: issued.id, name };
      });
      return run();
    },
  };
}

export function createPairLockout(opts?: { maxFailures?: number; lockoutMs?: number; now?: () => number }) {
  const maxFailures = opts?.maxFailures ?? PAIR_MAX_FAILURES;
  const lockoutMs = opts?.lockoutMs ?? PAIR_LOCKOUT_MS;
  const now = opts?.now ?? (() => Date.now());
  const hits = new Map<string, { failures: number; lockedUntil: number }>();
  const key = (ip: string | undefined | null) => (ip && ip.trim()) ? ip.trim() : "unknown";
  return {
    blocked(ip: string | undefined | null): boolean {
      const r = hits.get(key(ip));
      if (!r) return false;
      if (r.lockedUntil > now()) return true;
      if (r.lockedUntil > 0 && r.lockedUntil <= now()) hits.delete(key(ip));
      return false;
    },
    fail(ip: string | undefined | null) {
      const k = key(ip);
      const r = hits.get(k) ?? { failures: 0, lockedUntil: 0 };
      if (r.lockedUntil > now()) return;
      r.failures += 1;
      if (r.failures >= maxFailures) r.lockedUntil = now() + lockoutMs;
      hits.set(k, r);
    },
    clear(ip: string | undefined | null) { hits.delete(key(ip)); },
  };
}
