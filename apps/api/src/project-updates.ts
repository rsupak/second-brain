// Project progress from bot conversations (bot-ideas M3, server side). A bot logs "where Richard got to" on a project;
// Bailey can then answer "where was I on X?" from anywhere via GET /projects/context.
// Append-only: updates are recorded in project_updates (created iff missing). They never change the projects row;
// a reported status / next step is shown next to the project's own fields, and applying it stays Richard's call.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createProjectStore, ideaCountsByProject, PROJECT_STATUSES, type Project } from "./projects.js";
import { projectView } from "./projects-routes.js";

export type ProjectUpdate = {
  id: string; project_id: string; external_key: string; summary: string; status: string | null; next_step: string | null;
  waiting_on: string | null; source_bot: string; conversation_ref: string | null; created_at: number;
};

/** Idempotent: CREATE TABLE / INDEX IF NOT EXISTS. Never drops, renames or rewrites existing tables. */
export function ensureProjectUpdateTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_updates (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    external_key TEXT NOT NULL UNIQUE,
    summary TEXT NOT NULL,
    status TEXT,
    next_step TEXT,
    waiting_on TEXT,
    source_bot TEXT NOT NULL,
    conversation_ref TEXT,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS project_updates_project_created ON project_updates(project_id, created_at DESC)`);
}

export function projectUpdateState(db: Database.Database) {
  const exists = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_updates'`).get();
  return { table: exists, rows: exists ? (db.prepare(`SELECT count(*) FROM project_updates`).pluck().get() as number) : 0 };
}

const viewUpdate = (u: ProjectUpdate) => ({
  id: u.id, projectId: u.project_id, externalKey: u.external_key, summary: u.summary, status: u.status, nextStep: u.next_step,
  waitingOn: u.waiting_on, sourceBot: u.source_bot, conversationRef: u.conversation_ref, createdAt: u.created_at,
});

export function createProjectUpdateStore(db: Database.Database, now = () => Date.now()) {
  ensureProjectUpdateTables(db);
  const byKey = db.prepare(`SELECT * FROM project_updates WHERE external_key = ?`);
  return {
    byKey: (k: string) => (byKey.get(k) as ProjectUpdate | undefined) ?? null,
    recent: (projectId: string, limit = 10) => db.prepare(`SELECT * FROM project_updates WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(projectId, limit) as ProjectUpdate[],
    /** Insert-only; returns the existing row (created=false) if the key was already recorded. Never overwrites. */
    add(u: Omit<ProjectUpdate, "id" | "created_at">): { update: ProjectUpdate; created: boolean } {
      const row: ProjectUpdate = { ...u, id: randomUUID(), created_at: now() };
      const r = db.prepare(`INSERT INTO project_updates (id, project_id, external_key, summary, status, next_step, waiting_on, source_bot, conversation_ref, created_at)
        VALUES (@id, @project_id, @external_key, @summary, @status, @next_step, @waiting_on, @source_bot, @conversation_ref, @created_at)
        ON CONFLICT(external_key) DO NOTHING`).run(row);
      return r.changes === 1 ? { update: row, created: true } : { update: (byKey.get(u.external_key) as ProjectUpdate), created: false };
    },
  };
}

/** Exact id, else case-insensitive exact name, among non-deleted projects. */
export function resolveProject(db: Database.Database, ref: string): Project | null {
  const store = createProjectStore(db);
  const byId = store.get(ref);
  if (byId && byId.status !== "deleted") return byId;
  const r = db.prepare(`SELECT id FROM projects WHERE name = ? COLLATE NOCASE AND status != 'deleted' ORDER BY created_at LIMIT 1`).pluck().get(ref.trim()) as string | undefined;
  return r ? store.get(r) : null;
}

const openProjectNames = (db: Database.Database) =>
  db.prepare(`SELECT name FROM projects WHERE status != 'deleted' ORDER BY name COLLATE NOCASE`).pluck().all() as string[];

const KEY = /^[\x21-\x7e]+$/;
const UpdateBody = z.object({
  project: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(4000),
  status: z.enum(PROJECT_STATUSES.filter(s => s !== "deleted") as [string, ...string[]]).nullable().optional(),
  nextStep: z.string().trim().min(1).max(500).nullable().optional(),
  waitingOn: z.string().trim().min(1).max(500).nullable().optional(),
  sourceBot: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._:-]*$/),
  conversationRef: z.string().trim().min(1).max(300).nullable().optional(),
  externalKey: z.string().trim().min(3).max(300).regex(KEY),
}).strict();
const ContextQuery = z.object({ project: z.string().trim().min(1).max(200), updates: z.coerce.number().int().min(1).max(50).default(10) }).strict();

/** Read-only project context for "where was I on X?": project fields, latest reported state, recent updates, linked ideas. */
export function projectContext(db: Database.Database, p: Project, updatesLimit = 10) {
  const updates = createProjectUpdateStore(db).recent(p.id, updatesLimit);
  const latestWith = (f: "status" | "next_step" | "waiting_on") => updates.find(u => u[f] !== null) ?? null;
  const ns = latestWith("next_step"), st = latestWith("status"), wo = latestWith("waiting_on");
  const ideas = db.prepare(`SELECT id, title, origin, created_at FROM ideas WHERE project_id = ? AND depth = 0 ORDER BY created_at DESC LIMIT 20`).all(p.id);
  return {
    project: projectView(p, ideaCountsByProject(db).get(p.id) ?? 0),
    reported: {
      status: st ? { value: st.status, at: st.created_at, by: st.source_bot } : null,
      nextStep: ns ? { value: ns.next_step, at: ns.created_at, by: ns.source_bot } : null,
      waitingOn: wo ? { value: wo.waiting_on, at: wo.created_at, by: wo.source_bot } : null,
    },
    lastActivityAt: Math.max(updates[0]?.created_at ?? 0, p.last_updated ?? 0) || null,
    updates: updates.map(viewUpdate),
    ideas,
  };
}

// POST /projects/updates (append-only, idempotent by externalKey) and GET /projects/context?project=<id or name>.
export async function projectUpdateRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  const store = createProjectUpdateStore(opts.db);
  app.post("/projects/updates", async (req, reply) => {
    const b = UpdateBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "Invalid project update", details: b.error.issues });
    const existing = store.byKey(b.data.externalKey);
    if (existing) return reply.code(200).send({ created: false, update: viewUpdate(existing) });
    const p = resolveProject(opts.db, b.data.project);
    if (!p) return reply.code(404).send({ error: "Project not found", projects: openProjectNames(opts.db) });
    const r = store.add({
      project_id: p.id, external_key: b.data.externalKey, summary: b.data.summary, status: b.data.status ?? null,
      next_step: b.data.nextStep ?? null, waiting_on: b.data.waitingOn ?? null, source_bot: b.data.sourceBot, conversation_ref: b.data.conversationRef ?? null,
    });
    return reply.code(r.created ? 201 : 200).send({ created: r.created, update: viewUpdate(r.update), project: { id: p.id, name: p.name } });
  });
  app.get("/projects/context", async (req, reply) => {
    const q = ContextQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    const p = resolveProject(opts.db, q.data.project);
    if (!p) return reply.code(404).send({ error: "Project not found", projects: openProjectNames(opts.db) });
    reply.header("cache-control", "no-store");
    return projectContext(opts.db, p, q.data.updates);
  });
}
