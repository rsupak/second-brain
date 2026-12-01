// M3 approvals queue: Bailey and the bots PROPOSE actions/drafts here; Richard approves or rejects them.
// Recording a decision never executes anything (execution is out of scope for M3 milestone 1).
// Additive schema only: the table and index are created iff missing; nothing is ever dropped or rewritten.
// Every status change is conditional on status = 'pending', so a decision can never overwrite a newer one.
// Bot inbox (M1): optional external_key column (added iff missing) + unique partial index, so a bot that retries
// POST /approvals with the same key gets the existing row back (200) instead of a duplicate. Existing rows are never rewritten.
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
  external_key: string | null;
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
  // Additive column, only if missing (ALTER TABLE ADD COLUMN keeps every row and the CHECK constraints as they are).
  if (!hasExternalKeyColumn(db)) db.exec(`ALTER TABLE approvals ADD COLUMN external_key TEXT`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS approvals_external_key ON approvals(external_key) WHERE external_key IS NOT NULL`);
}

function hasExternalKeyColumn(db: Database.Database): boolean {
  return (db.prepare(`PRAGMA table_info(approvals)`).all() as { name: string }[]).some(c => c.name === "external_key");
}

export function approvalState(db: Database.Database) {
  const exists = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='approvals'`).get();
  if (!exists) return { table: false, rows: 0, externalKey: false, externalKeyIndex: false };
  return {
    table: true,
    rows: (db.prepare(`SELECT count(*) FROM approvals`).pluck().get() as number) ?? 0,
    externalKey: hasExternalKeyColumn(db),
    externalKeyIndex: !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='approvals_external_key'`).get(),
  };
}

export type DecideResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_pending"; approval: Approval };

export function createApprovalStore(db: Database.Database, now = () => Date.now()) {
  ensureApprovalTables(db);
  const get = (id: string) => (db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Approval | undefined) ?? null;
  const getByExternalKey = (key: string) => (db.prepare(`SELECT * FROM approvals WHERE external_key = ?`).get(key) as Approval | undefined) ?? null;
  type AddInput = { kind: ApprovalKind; title: string; detail?: string | null; source?: string | null; proposedBy: string; externalKey?: string | null };
  const add = (input: AddInput): Approval => {
    const a: Approval = {
      id: randomUUID(), kind: input.kind, title: input.title, detail: input.detail ?? null, source: input.source ?? null,
      proposed_by: input.proposedBy, status: "pending", created_at: now(), decided_at: null, decided_by: null, decision_note: null,
      external_key: input.externalKey ?? null,
    };
    db.prepare(`INSERT INTO approvals (id, kind, title, detail, source, proposed_by, status, created_at, external_key)
      VALUES (@id, @kind, @title, @detail, @source, @proposed_by, 'pending', @created_at, @external_key)`).run(a);
    return a;
  };
  return {
    get,
    getByExternalKey,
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
    add,
    /** Idempotent add: with an externalKey that already exists, returns that row unchanged (created=false); never overwrites it. */
    addOrGet(input: AddInput): { approval: Approval; created: boolean } {
      const key = input.externalKey ?? null;
      if (key === null) return { approval: add(input), created: true };
      const existing = getByExternalKey(key);
      if (existing) return { approval: existing, created: false };
      try {
        return { approval: add(input), created: true };
      } catch (e: any) {
        // Another writer inserted the same key between the lookup and the insert: return its row, not an error.
        const raced = String(e?.code ?? "").startsWith("SQLITE_CONSTRAINT") ? getByExternalKey(key) : null;
        if (raced) return { approval: raced, created: false };
        throw e;
      }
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
  externalKey: a.external_key ?? null,
});

const Create = z.object({
  kind: z.enum(APPROVAL_KINDS),
  title: z.string().trim().min(1).max(300),
  detail: z.string().trim().max(5000).nullable().optional(),
  source: z.string().trim().max(300).nullable().optional(),
  proposedBy: z.string().trim().min(1).max(100),
  // Optional caller-chosen idempotency key (e.g. "grok-bot:checkin:2026-11-30"); printable ASCII, no spaces.
  externalKey: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/).nullable().optional(),
}).strict();
const Decide = z.object({ note: z.string().trim().max(1000).nullable().optional() }).strict();
const List = z.object({ status: z.enum(["all", ...APPROVAL_STATUSES]).default("pending"), limit: z.coerce.number().int().min(1).max(500).default(200) });
const Id = z.object({ id: z.string().min(1).max(100) });

// GET /approvals?status=pending|approved|rejected|all, GET /approvals/:id, POST /approvals (201 new; 200 + existing row when
// externalKey repeats), POST /approvals/:id/approve, POST /approvals/:id/reject.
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
    const r = store.addOrGet(b.data);
    return reply.code(r.created ? 201 : 200).send({ approval: viewApproval(r.approval), created: r.created });
  });
  app.get("/approvals/:id", async (req, reply) => {
    const p = Id.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: "Invalid request" });
    const a = store.get(p.data.id);
    if (!a) return reply.code(404).send({ error: "Approval not found" });
    reply.header("cache-control", "no-store");
    return { approval: viewApproval(a) };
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
