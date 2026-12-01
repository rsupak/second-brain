// Project status suggestions (company-man). Bots only SUGGEST a project status; Richard approves or rejects.
// A suggestion never changes the project by itself. Approve applies it only while the suggestion is still pending AND
// the project's status is still what it was when the bot suggested it (otherwise 409 stale; nothing is overwritten).
// Additive schema only: table + index created iff missing.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createProjectStore } from "./projects.js";

export const SUGGESTION_STATUSES = ["pending", "approved", "rejected"] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];
export type StatusSuggestion = {
  id: string; project_id: string; update_id: string | null; from_status: string; proposed_status: string; reason: string | null;
  source_bot: string; external_key: string; status: SuggestionStatus; created_at: number; decided_at: number | null;
  decided_by: string | null; decision_note: string | null;
};

export function ensureStatusSuggestionTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_status_suggestions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    update_id TEXT,
    from_status TEXT NOT NULL,
    proposed_status TEXT NOT NULL,
    reason TEXT,
    source_bot TEXT NOT NULL,
    external_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    decision_note TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS project_status_suggestions_status ON project_status_suggestions(status, created_at DESC)`);
}

export const viewSuggestion = (s: StatusSuggestion, projectName?: string | null) => ({
  id: s.id, projectId: s.project_id, project: projectName ?? null, updateId: s.update_id, fromStatus: s.from_status, proposedStatus: s.proposed_status,
  reason: s.reason, sourceBot: s.source_bot, externalKey: s.external_key, status: s.status, createdAt: s.created_at,
  decidedAt: s.decided_at, decidedBy: s.decided_by, decisionNote: s.decision_note,
});

export type DecideSuggestion =
  | { ok: true; suggestion: StatusSuggestion }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_pending" | "stale" | "project_missing"; suggestion: StatusSuggestion; currentStatus?: string };

export function createStatusSuggestionStore(db: Database.Database, now = () => Date.now()) {
  ensureStatusSuggestionTables(db);
  const get = (id: string) => (db.prepare(`SELECT * FROM project_status_suggestions WHERE id = ?`).get(id) as StatusSuggestion | undefined) ?? null;
  const byKey = (k: string) => (db.prepare(`SELECT * FROM project_status_suggestions WHERE external_key = ?`).get(k) as StatusSuggestion | undefined) ?? null;
  const projects = createProjectStore(db, now);
  const approveTx = db.transaction((id: string, by: string, note: string | null): DecideSuggestion => {
    const s = get(id);
    if (!s) return { ok: false, reason: "not_found" };
    if (s.status !== "pending") return { ok: false, reason: "not_pending", suggestion: s };
    const p = projects.get(s.project_id);
    if (!p || p.status === "deleted") return { ok: false, reason: "project_missing", suggestion: s };
    if (p.status !== s.from_status) return { ok: false, reason: "stale", suggestion: s, currentStatus: p.status };
    const r = db.prepare(`UPDATE project_status_suggestions SET status='approved', decided_at=?, decided_by=?, decision_note=? WHERE id=? AND status='pending'`).run(now(), by, note, id);
    if (r.changes !== 1) return { ok: false, reason: "not_pending", suggestion: get(id)! };
    projects.update(p.id, { status: s.proposed_status as any });
    return { ok: true, suggestion: get(id)! };
  });
  return {
    get, byKey,
    list(status: SuggestionStatus | "all" = "pending", limit = 100): (StatusSuggestion & { project_name: string | null })[] {
      const lim = Math.max(1, Math.min(500, limit));
      const base = `SELECT s.*, p.name AS project_name FROM project_status_suggestions s LEFT JOIN projects p ON p.id = s.project_id`;
      return (status === "all"
        ? db.prepare(`${base} ORDER BY s.created_at DESC, s.rowid DESC LIMIT ?`).all(lim)
        : db.prepare(`${base} WHERE s.status = ? ORDER BY s.created_at DESC, s.rowid DESC LIMIT ?`).all(status, lim)) as any[];
    },
    /** Insert-only; returns the existing row for a repeated key. Never overwrites. */
    suggest(input: { project_id: string; update_id: string | null; from_status: string; proposed_status: string; reason: string | null; source_bot: string; external_key: string }): { suggestion: StatusSuggestion; created: boolean } {
      const row: StatusSuggestion = { ...input, id: randomUUID(), status: "pending", created_at: now(), decided_at: null, decided_by: null, decision_note: null };
      const r = db.prepare(`INSERT INTO project_status_suggestions (id, project_id, update_id, from_status, proposed_status, reason, source_bot, external_key, status, created_at)
        VALUES (@id, @project_id, @update_id, @from_status, @proposed_status, @reason, @source_bot, @external_key, 'pending', @created_at)
        ON CONFLICT(external_key) DO NOTHING`).run(row);
      return r.changes === 1 ? { suggestion: row, created: true } : { suggestion: byKey(input.external_key)!, created: false };
    },
    approve: (id: string, by = "richard", note: string | null = null) => approveTx.immediate(id, by, note),
    reject(id: string, by = "richard", note: string | null = null): DecideSuggestion {
      const r = db.prepare(`UPDATE project_status_suggestions SET status='rejected', decided_at=?, decided_by=?, decision_note=? WHERE id=? AND status='pending'`).run(now(), by, note, id);
      const s = get(id);
      if (!s) return { ok: false, reason: "not_found" };
      return r.changes === 1 ? { ok: true, suggestion: s } : { ok: false, reason: "not_pending", suggestion: s };
    },
  };
}
