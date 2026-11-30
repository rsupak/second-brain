// Manually updated Grok Bot / shared weekly-limit snapshots. Table created iff missing (additive; never dropped).
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

export type UsageSnapshot = {
  id: string;
  percent_used: number;
  resets_at: string;
  extra_credits_usd: number;
  source: string;
  note: string | null;
  as_of: number;
  created_at: number;
};

const SEED = {
  percent_used: 97.7,
  resets_at: "2026-11-30T14:05:00-06:00",
  extra_credits_usd: 0,
  source: "Grok Bot usage report",
  note: "Weekly limit is shared with Richard's other apps.",
  as_of: Date.parse("2026-11-29T19:26:00-06:00"),
};

export function ensureUsageTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS usage_snapshots (
    id TEXT PRIMARY KEY,
    percent_used REAL NOT NULL,
    resets_at TEXT NOT NULL,
    extra_credits_usd REAL NOT NULL,
    source TEXT NOT NULL,
    note TEXT,
    as_of INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS usage_snapshots_as_of ON usage_snapshots(as_of DESC, created_at DESC)`);
}

export function createUsageStore(db: Database.Database, now = () => Date.now()) {
  ensureUsageTables(db);
  const row = (r: any): UsageSnapshot => ({
    id: r.id, percent_used: r.percent_used, resets_at: r.resets_at, extra_credits_usd: r.extra_credits_usd,
    source: r.source, note: r.note ?? null, as_of: r.as_of, created_at: r.created_at,
  });
  return {
    latest(): UsageSnapshot | null {
      const r = db.prepare(`SELECT * FROM usage_snapshots ORDER BY as_of DESC, created_at DESC LIMIT 1`).get();
      return r ? row(r) : null;
    },
    add(input: { percent_used: number; resets_at: string; extra_credits_usd: number; source: string; note?: string | null; as_of?: number }) {
      const t = now();
      const s: UsageSnapshot = {
        id: randomUUID(), percent_used: input.percent_used, resets_at: input.resets_at,
        extra_credits_usd: input.extra_credits_usd, source: input.source, note: input.note ?? null,
        as_of: input.as_of ?? t, created_at: t,
      };
      db.prepare(`INSERT INTO usage_snapshots (id, percent_used, resets_at, extra_credits_usd, source, note, as_of, created_at)
        VALUES (@id, @percent_used, @resets_at, @extra_credits_usd, @source, @note, @as_of, @created_at)`).run(s);
      return s;
    },
  };
}

/** Insert the initial 97.7% snapshot only when the table is empty (idempotent). */
export function seedUsageSnapshot(db: Database.Database, now = () => Date.now()) {
  const store = createUsageStore(db, now);
  if (store.latest()) return { inserted: false };
  store.add({ ...SEED, note: SEED.note, as_of: SEED.as_of });
  return { inserted: true };
}

export function viewUsage(s: UsageSnapshot | null, now = Date.now()) {
  if (!s) return null;
  const resetsAtMs = Date.parse(s.resets_at);
  return {
    percentUsed: s.percent_used,
    resetsAt: s.resets_at,
    resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
    resetsInMs: Number.isFinite(resetsAtMs) ? resetsAtMs - now : null,
    extraCreditsUsd: s.extra_credits_usd,
    source: s.source,
    note: s.note,
    asOf: s.as_of,
    tone: s.percent_used > 95 ? "red" : s.percent_used > 80 ? "amber" : "cyan",
  };
}
