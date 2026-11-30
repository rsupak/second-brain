// M3 approvals queue: Bailey and the bots PROPOSE actions/drafts here; Richard approves or rejects them.
// Recording a decision never executes anything (execution is out of scope for M3 milestone 1).
// Additive schema only: the table and index are created iff missing; nothing is ever dropped or rewritten.
// Every status change is conditional on status = 'pending', so a decision can never overwrite a newer one.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const APPROVAL_KINDS = ["message", "memory", "local_action", "ingest", "other"] as const;
export const APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export type Approval = {
  id: string;
  kind: ApprovalKind;
  title: string;
  detail: string | null;
  source: string | null;
  proposed_by: string;
  status: ApprovalStatus;
  created_at: number;
  decided_at: number | null;
  decided_by: string | null;
  decision_note: string | null;
};

/** Idempotent: CREATE TABLE / INDEX IF NOT EXISTS. Never drops, renames or rewrites existing tables. */
export function ensureApprovalTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('message','memory','local_action','ingest','other')),
    title TEXT NOT NULL,
    detail TEXT,
    source TEXT,
    proposed_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    decision_note TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS approvals_status_created ON approvals(status, created_at DESC)`);
}

export function approvalState(db: Database.Database) {
  const exists = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='approvals'`).get();
  if (!exists) return { table: false, rows: 0 };
  return { table: true, rows: (db.prepare(`SELECT count(*) FROM approvals`).pluck().get() as number) ?? 0 };
}

export type DecideResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_pending"; approval: Approval };

export function createApprovalStore(db: Database.Database, now = () => Date.now()) {
  ensureApprovalTables(db);
  const get = (id: string) => (db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Approval | undefined) ?? null;
  return {
    get,
    list(status: ApprovalStatus | "all" = "pending", limit = 200): Approval[] {
      const lim = Math.max(1, Math.min(500, limit));
      return status === "all"
        ? db.prepare(`SELECT * FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(lim) as Approval[]
        : db.prepare(`SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(status, lim) as Approval[];
    },
    counts(): Record<ApprovalStatus, number> {
      const out: Record<ApprovalStatus, number> = { pending: 0, approved: 0, rejected: 0 };
      for (const r of db.prepare(`SELECT status, count(*) AS n FROM approvals GROUP BY status`).all() as { status: ApprovalStatus; n: number }[]) out[r.status] = r.n;
      return out;
    },
    add(input: { kind: ApprovalKind; title: string; detail?: string | null; source?: string | null; proposedBy: string }): Approval {
      const a: Approval = {
        id: randomUUID(), kind: input.kind, title: input.title, detail: input.detail ?? null, source: input.source ?? null,
        proposed_by: input.proposedBy, status: "pending", created_at: now(), decided_at: null, decided_by: null, decision_note: null,
      };
      db.prepare(`INSERT INTO approvals (id, kind, title, detail, source, proposed_by, status, created_at)
        VALUES (@id, @kind, @title, @detail, @source, @proposed_by, 'pending', @created_at)`).run(a);
      return a;
    },
    /** Records a decision only while the row is still pending. Never executes the proposed action. */
    decide(id: string, to: "approved" | "rejected", by: string, note?: string | null): DecideResult {
      const r = db.prepare(`UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?
        WHERE id = ? AND status = 'pending'`).run(to, now(), by, note ?? null, id);
      const row = get(id);
      if (!row) return { ok: false, reason: "not_found" };
      if (r.changes !== 1) return { ok: false, reason: "not_pending", approval: row };
      return { ok: true, approval: row };
    },
  };
}

export const viewApproval = (a: Approval) => ({
  id: a.id, kind: a.kind, title: a.title, detail: a.detail, source: a.source, proposedBy: a.proposed_by,
  status: a.status, createdAt: a.created_at, decidedAt: a.decided_at, decidedBy: a.decided_by, decisionNote: a.decision_note,
});

const Create = z.object({
  kind: z.enum(APPROVAL_KINDS),
  title: z.string().trim().min(1).max(300),
  detail: z.string().trim().max(5000).nullable().optional(),
  source: z.string().trim().max(300).nullable().optional(),
  proposedBy: z.string().trim().min(1).max(100),
}).strict();
const Decide = z.object({ note: z.string().trim().max(1000).nullable().optional() }).strict();
const List = z.object({ status: z.enum(["all", ...APPROVAL_STATUSES]).default("pending"), limit: z.coerce.number().int().min(1).max(500).default(200) });
const Id = z.object({ id: z.string().min(1).max(100) });

// GET /approvals?status=pending|approved|rejected|all, POST /approvals, POST /approvals/:id/approve, POST /approvals/:id/reject.
// Same protection as every other route: the root cross-site guard and the device-token guard (registered in server.ts).
export async function approvalsRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  const store = createApprovalStore(opts.db);
  app.get("/approvals", async (req, reply) => {
    const q = List.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store");
    return { counts: store.counts(), approvals: store.list(q.data.status, q.data.limit).map(viewApproval) };
  });
  app.post("/approvals", async (req, reply) => {
    const b = Create.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "Invalid approval", details: b.error.issues });
    return reply.code(201).send({ approval: viewApproval(store.add(b.data)) });
  });
  const decide = (to: "approved" | "rejected") => async (req: any, reply: any) => {
    const p = Id.safeParse(req.params); const b = Decide.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "Invalid request" });
    const r = store.decide(p.data.id, to, "richard", b.data.note ?? null);
    if (!r.ok && r.reason === "not_found") return reply.code(404).send({ error: "Approval not found" });
    if (!r.ok) return reply.code(409).send({ error: `Already ${r.approval.status}`, approval: viewApproval(r.approval) });
    // Recording only: nothing is sent, run or saved as a result of this decision in milestone 1.
    return { approval: viewApproval(r.approval), executed: false };
  };
  app.post("/approvals/:id/approve", decide("approved"));
  app.post("/approvals/:id/reject", decide("rejected"));
}
