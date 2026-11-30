// Per-device bearer tokens for non-loopback access (M2). Hashes only in the DB; the raw token is never logged.
// Loopback requests (127.0.0.1 / ::1) skip this check so local dashboard and existing clients stay unchanged.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export function isLoopbackAddress(ip: string | undefined | null): boolean {
  const v = (ip ?? "").trim().toLowerCase();
  return v === "127.0.0.1" || v === "::1" || v === "localhost" || v === "::ffff:127.0.0.1" || v === "";
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex"), bb = Buffer.from(b, "hex");
  if (ba.length !== 32 || bb.length !== 32) return false;
  return timingSafeEqual(ba, bb);
}

/** Additive: create the table iff missing. Never drops or rewrites existing tables. */
export function ensureDeviceTokenTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS device_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS device_tokens_hash ON device_tokens(token_hash)`);
}

export function extraHashList(env = process.env.SECOND_BRAIN_DEVICE_TOKEN_HASHES): string[] {
  return (env ?? "").split(/[,\s]+/).map(s => s.trim().toLowerCase()).filter(h => /^[0-9a-f]{64}$/.test(h));
}

export function createDeviceTokenStore(db: Database.Database, now = () => Date.now()) {
  ensureDeviceTokenTables(db);
  return {
    issue(name: string): { id: string; token: string; token_hash: string } {
      const token = randomBytes(32).toString("base64url");
      const token_hash = hashDeviceToken(token);
      const id = randomUUID();
      db.prepare(`INSERT INTO device_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)`).run(id, name, token_hash, now());
      return { id, token, token_hash };
    },
    findActiveHash(hash: string): { id: string; name: string } | null {
      const r = db.prepare(`SELECT id, name FROM device_tokens WHERE token_hash = ? AND revoked_at IS NULL`).get(hash) as { id: string; name: string } | undefined;
      return r ?? null;
    },
    touch(id: string) { db.prepare(`UPDATE device_tokens SET last_used_at = ? WHERE id = ?`).run(now(), id); },
    countActive(): number {
      return (db.prepare(`SELECT count(*) FROM device_tokens WHERE revoked_at IS NULL`).pluck().get() as number) ?? 0;
    },
  };
}

export type AuthDecision = { ok: true; loopback: boolean; device?: string } | { ok: false; code: 401; error: string };

export function checkDeviceAuth(
  ip: string | undefined,
  authorization: string | undefined,
  store: { findActiveHash(hash: string): { id: string; name: string } | null; touch(id: string): void; countActive(): number },
  extraHashes: string[] = extraHashList(),
): AuthDecision {
  if (isLoopbackAddress(ip)) return { ok: true, loopback: true };
  const raw = authorization ?? "";
  const m = raw.match(/^Bearer\s+(\S+)$/i);
  if (!m) return { ok: false, code: 401, error: "Authorization required" };
  const hash = hashDeviceToken(m[1]!);
  const row = store.findActiveHash(hash);
  if (row) { store.touch(row.id); return { ok: true, loopback: false, device: row.name }; }
  if (extraHashes.some(h => hashesEqual(h, hash))) return { ok: true, loopback: false, device: "env" };
  return { ok: false, code: 401, error: "Authorization required" };
}

/** Never log the bearer token; only the decision and (on success) the device name. */
export function addDeviceAuthGuard(app: FastifyInstance, opts: { db: Database.Database }) {
  const store = createDeviceTokenStore(opts.db);
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const path = (request.url || "").split("?")[0];
    // Phone completes pairing over the tailnet before it has a bearer token.
    if (request.method === "POST" && path === "/pair/complete") return;
    const d = checkDeviceAuth(request.ip, request.headers.authorization, store);
    if (!d.ok) {
      request.log.warn({ method: request.method, url: request.url, ip: request.ip }, d.error);
      return reply.code(d.code).send({ error: d.error });
    }
  });
}

export function parseBindHosts(env = process.env.SECOND_BRAIN_BIND, fallback = "127.0.0.1"): string[] {
  const raw = (env && env.trim()) ? env : fallback;
  const hosts = raw.split(",").map(s => s.trim()).filter(Boolean);
  return hosts.length ? [...new Set(hosts)] : [fallback];
}
