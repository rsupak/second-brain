// Company Man (company-man branch): CEO-style idea reviews and the promote-idea flow.
// - Review queue + packets (read-only) built from existing data: idea, expansion children, evaluation, research findings.
// - POST /ideas/:id/reviews: Company Man's verdict (go/hold/drop), score, priority, notes; idempotent by externalKey.
// - POST /ideas/:id/promote: Richard's phone tap or voice command promotes an idea: creates (or links) a project in the
//   existing projects table, links ideas.project_id only where it is NULL, and adds a "project brief" task for Company Man.
//   One promotion per idea: promoting the same idea again returns the existing promotion and creates nothing.
// - GET /promotions: promotions with project and brief-task state (Company Man picks up open brief tasks).
// Additive schema only: idea_reviews and idea_promotions are created iff missing; existing tables are never altered.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createProjectStore, type Project } from "./projects.js";
import { createTaskStore } from "./tasks.js";

export const VERDICTS = ["go", "hold", "drop"] as const;
export const PRIORITIES = ["P1", "P2", "P3"] as const;
export const PROMOTE_VIA = ["phone", "voice", "chat", "bot"] as const;

export type IdeaReview = {
  id: string; idea_id: string; reviewer: string; verdict: (typeof VERDICTS)[number]; score: number | null; priority: string | null;
  notes: string; risks: string | null; first_milestone: string | null; external_key: string; created_at: number;
};
export type IdeaPromotion = {
  idea_id: string; project_id: string; task_id: string | null; created_project: number; via: string; requested_by: string;
  external_key: string | null; created_at: number;
};

export function ensureCompanyManTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS idea_reviews (
    id TEXT PRIMARY KEY,
    idea_id TEXT NOT NULL,
    reviewer TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('go','hold','drop')),
    score INTEGER CHECK (score IS NULL OR (score BETWEEN 0 AND 10)),
    priority TEXT CHECK (priority IS NULL OR priority IN ('P1','P2','P3')),
    notes TEXT NOT NULL,
    risks TEXT,
    first_milestone TEXT,
    external_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idea_reviews_idea_created ON idea_reviews(idea_id, created_at DESC)`);
  db.exec(`CREATE TABLE IF NOT EXISTS idea_promotions (
    idea_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT,
    created_project INTEGER NOT NULL DEFAULT 0,
    via TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    external_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idea_promotions_project ON idea_promotions(project_id)`);
}

export function companyManState(db: Database.Database) {
  const t = (n: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(n);
  const c = (n: string) => (t(n) ? (db.prepare(`SELECT count(*) FROM ${n}`).pluck().get() as number) : 0);
  return { idea_reviews: { table: t("idea_reviews"), rows: c("idea_reviews") }, idea_promotions: { table: t("idea_promotions"), rows: c("idea_promotions") } };
}

const viewReview = (r: IdeaReview) => ({
  id: r.id, ideaId: r.idea_id, reviewer: r.reviewer, verdict: r.verdict, score: r.score, priority: r.priority, notes: r.notes,
  risks: r.risks, firstMilestone: r.first_milestone, externalKey: r.external_key, createdAt: r.created_at,
});

export class PromoteError extends Error { constructor(public code: 404 | 409, msg: string) { super(msg); } }

export function createCompanyMan(db: Database.Database, now = () => Date.now()) {
  ensureCompanyManTables(db);
  const has = (t: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
  const projects = createProjectStore(db, now);
  const tasks = createTaskStore(db, now);
  const idea = (id: string) => db.prepare(`SELECT id, title, content, origin, depth, project_id, created_at FROM ideas WHERE id = ?`).get(id) as
    { id: string; title: string; content: string; origin: string; depth: number; project_id: string | null; created_at: string } | undefined;
  const reviewsFor = (id: string) => db.prepare(`SELECT * FROM idea_reviews WHERE idea_id = ? ORDER BY created_at DESC, rowid DESC`).all(id) as IdeaReview[];
  const promotionFor = (id: string) => (db.prepare(`SELECT * FROM idea_promotions WHERE idea_id = ?`).get(id) as IdeaPromotion | undefined) ?? null;

  const viewPromotion = (p: IdeaPromotion) => {
    const proj = projects.get(p.project_id); const task = p.task_id ? tasks.get(p.task_id) : undefined; const i = idea(p.idea_id);
    return {
      ideaId: p.idea_id, idea: i ? i.title : null, projectId: p.project_id, project: proj ? { name: proj.name, status: proj.status, nextStep: proj.next_step } : null,
      createdProject: !!p.created_project, briefTask: task ? { id: task.id, title: task.title, status: task.status } : null,
      via: p.via, requestedBy: p.requested_by, externalKey: p.external_key, createdAt: p.created_at,
    };
  };

  function packet(id: string) {
    const i = idea(id); if (!i) return null;
    const children = db.prepare(`SELECT id, title, content, depth FROM ideas WHERE parent_id = ? ORDER BY created_at`).all(id) as { id: string; title: string; content: string; depth: number }[];
    const ev = has("idea_evaluations") ? db.prepare(`SELECT * FROM idea_evaluations WHERE idea_id = ?`).get(id) as any : undefined;
    const parse = (s: string) => { try { return JSON.parse(s); } catch { return s; } };
    const findings = has("research_findings") ? db.prepare(`SELECT claim, quote, verified FROM research_findings WHERE idea_id = ? ORDER BY verified DESC, created_at DESC LIMIT 8`).all(id) : [];
    return {
      idea: i,
      children: children.map(c => ({ ...c, content: c.content.length > 600 ? c.content.slice(0, 600) + "…" : c.content })),
      evaluation: ev ? { score: ev.feasibility + ev.relevance + ev.novelty - ev.cost, feasibility: ev.feasibility, cost: ev.cost, relevance: ev.relevance, novelty: ev.novelty,
        summary: ev.summary, requirements: parse(ev.requirements), limitations: parse(ev.limitations) } : null,
      findings,
      reviews: reviewsFor(id).map(viewReview),
      promotion: (() => { const p = promotionFor(id); return p ? viewPromotion(p) : null; })(),
    };
  }

  /** Root ideas (Richard's or from the bots) that are expanded and scored, not yet reviewed or promoted. Newest first. */
  function queue(limit = 5) {
    if (!has("idea_evaluations")) return [];
    const ids = db.prepare(`SELECT i.id FROM ideas i JOIN idea_evaluations e ON e.idea_id = i.id
      WHERE i.depth = 0 AND i.origin IN ('user','grok-bot')
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.type='expand_idea' AND j.status='completed' AND json_extract(j.payload,'$.ideaId') = i.id)
        AND NOT EXISTS (SELECT 1 FROM idea_reviews r WHERE r.idea_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM idea_promotions p WHERE p.idea_id = i.id)
      ORDER BY i.created_at DESC LIMIT ?`).pluck().all(Math.max(1, Math.min(20, limit))) as string[];
    return ids.map(id => packet(id)!);
  }

  function addReview(ideaId: string, r: { reviewer: string; verdict: IdeaReview["verdict"]; score?: number | null; priority?: string | null; notes: string; risks?: string | null; firstMilestone?: string | null; externalKey: string }) {
    const existing = db.prepare(`SELECT * FROM idea_reviews WHERE external_key = ?`).get(r.externalKey) as IdeaReview | undefined;
    if (existing) {
      if (existing.idea_id !== ideaId) throw new PromoteError(409, "externalKey already used for a different idea");
      return { review: existing, created: false };
    }
    if (!idea(ideaId)) throw new PromoteError(404, "Idea not found");
    const row: IdeaReview = { id: randomUUID(), idea_id: ideaId, reviewer: r.reviewer, verdict: r.verdict, score: r.score ?? null, priority: r.priority ?? null,
      notes: r.notes, risks: r.risks ?? null, first_milestone: r.firstMilestone ?? null, external_key: r.externalKey, created_at: now() };
    const ins = db.prepare(`INSERT INTO idea_reviews (id, idea_id, reviewer, verdict, score, priority, notes, risks, first_milestone, external_key, created_at)
      VALUES (@id, @idea_id, @reviewer, @verdict, @score, @priority, @notes, @risks, @first_milestone, @external_key, @created_at) ON CONFLICT(external_key) DO NOTHING`).run(row);
    if (ins.changes !== 1) return { review: db.prepare(`SELECT * FROM idea_reviews WHERE external_key = ?`).get(r.externalKey) as IdeaReview, created: false };
    return { review: row, created: true };
  }

  type PromoteOpts = { projectId?: string | null; linkProjectId?: string | null; createNew?: boolean; projectName?: string | null; via: string; requestedBy: string; externalKey?: string | null };
  type PromoteResult = { promotion: IdeaPromotion; created: boolean; needsConfirmation?: undefined } | { needsConfirmation: true; candidate: Project; promotion?: undefined; created: false };
  const promoteTx = db.transaction((ideaId: string, o: PromoteOpts): PromoteResult => {
    const already = promotionFor(ideaId);
    if (already) return { promotion: already, created: false };
    if (o.externalKey) {
      const k = db.prepare(`SELECT idea_id FROM idea_promotions WHERE external_key = ?`).pluck().get(o.externalKey) as string | undefined;
      if (k && k !== ideaId) throw new PromoteError(409, "externalKey already used for a different idea");
    }
    const i = idea(ideaId); if (!i) throw new PromoteError(404, "Idea not found");
    if (i.depth !== 0) throw new PromoteError(409, "Only top-level ideas can be promoted");
    let project: Project | null = null; let createdProject = false;
    const linkId = o.linkProjectId ?? o.projectId ?? null; // projectId kept as an alias of linkProjectId
    const byName = (n: string) => db.prepare(`SELECT id FROM projects WHERE name = ? COLLATE NOCASE AND status != 'deleted' ORDER BY created_at LIMIT 1`).pluck().get(n) as string | undefined;
    if (linkId) { // explicit link chosen by Richard
      project = projects.get(linkId);
      if (!project || project.status === "deleted") throw new PromoteError(404, "Project not found");
    } else if (!o.createNew && i.project_id) { // the idea was already linked to a project earlier: keep that link
      const p = projects.get(i.project_id); if (p && p.status !== "deleted") project = p;
    }
    const wanted = (o.projectName?.trim() || i.title).slice(0, 120);
    if (!project && !o.createNew) { // a same-named project exists: never auto-link; Richard picks link or new. Nothing is written.
      const id = byName(wanted);
      if (id) return { needsConfirmation: true as const, candidate: projects.get(id)!, created: false as const };
    }
    const review = reviewsFor(ideaId)[0];
    if (!project) {
      let name = wanted; // createNew with a taken name gets a numbered name so project names stay unique
      for (let n = 2; byName(name); n++) name = `${wanted.slice(0, 112)} (${n})`;
      const desc = [i.content.slice(0, 1000), review ? `Company Man (${review.verdict}${review.priority ? ", " + review.priority : ""}): ${review.notes.slice(0, 500)}` : null].filter(Boolean).join("\n\n");
      project = projects.add({ name, description: desc, status: "planned", next_step: "Company Man: write the project brief" });
      createdProject = true;
    }
    db.prepare(`UPDATE ideas SET project_id = ? WHERE id = ? AND project_id IS NULL`).run(project.id, ideaId);
    const task = tasks.add(`Project brief for ${project.name} (Company Man)`, null, "promote",
      `Promoted idea ${ideaId}: ${i.title}. Company Man: write the project brief (goal, scope, milestones, roles, risks, first next step), log it with POST /projects/updates, then mark this task done.`);
    const row: IdeaPromotion = { idea_id: ideaId, project_id: project.id, task_id: task.id, created_project: createdProject ? 1 : 0, via: o.via, requested_by: o.requestedBy, external_key: o.externalKey ?? null, created_at: now() };
    db.prepare(`INSERT INTO idea_promotions (idea_id, project_id, task_id, created_project, via, requested_by, external_key, created_at)
      VALUES (@idea_id, @project_id, @task_id, @created_project, @via, @requested_by, @external_key, @created_at)`).run(row);
    return { promotion: row, created: true };
  });

  return {
    packet, queue, addReview, reviewsFor, promotionFor, viewPromotion, viewReview,
    promote: (ideaId: string, o: PromoteOpts): PromoteResult => promoteTx.immediate(ideaId, o),
    listPromotions(needsBrief = false, limit = 50) {
      const rows = db.prepare(`SELECT p.* FROM idea_promotions p ${needsBrief ? "JOIN tasks t ON t.id = p.task_id AND t.status = 'open'" : ""} ORDER BY p.created_at DESC LIMIT ?`).all(Math.max(1, Math.min(200, limit))) as IdeaPromotion[];
      return rows.map(viewPromotion);
    },
  };
}

const KEY = z.string().trim().min(3).max(300).regex(/^[\x21-\x7e]+$/);
const NAME = z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._:-]*$/);
const ReviewBody = z.object({
  reviewer: NAME, verdict: z.enum(VERDICTS), score: z.number().int().min(0).max(10).nullable().optional(),
  priority: z.enum(PRIORITIES).nullable().optional(), notes: z.string().trim().min(1).max(4000),
  risks: z.string().trim().min(1).max(2000).nullable().optional(), firstMilestone: z.string().trim().min(1).max(500).nullable().optional(), externalKey: KEY,
}).strict();
const PromoteBody = z.object({
  projectId: z.string().trim().min(1).max(100).nullable().optional(), linkProjectId: z.string().trim().min(1).max(100).nullable().optional(),
  createNew: z.boolean().optional(), projectName: z.string().trim().min(1).max(120).nullable().optional(),
  via: z.enum(PROMOTE_VIA), requestedBy: NAME.default("richard"), externalKey: KEY.nullable().optional(),
}).strict()
  .refine(b => !(b.projectId && b.linkProjectId && b.projectId !== b.linkProjectId), { message: "projectId and linkProjectId differ" })
  .refine(b => !(b.createNew && (b.projectId || b.linkProjectId)), { message: "use either createNew or linkProjectId" });
const Id = z.object({ id: z.string().min(1).max(100) });
const QueueQ = z.object({ limit: z.coerce.number().int().min(1).max(20).default(5) }).strict();
const PromList = z.object({ needsBrief: z.enum(["0", "1"]).default("0"), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();

export async function companyManRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  const cm = createCompanyMan(opts.db);
  const fail = (reply: any, e: unknown) => { if (e instanceof PromoteError) return reply.code(e.code).send({ error: e.message }); throw e; };
  app.get("/reviews/queue", async (req, reply) => {
    const q = QueueQ.safeParse(req.query ?? {}); if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store");
    const ideas = cm.queue(q.data.limit); return { count: ideas.length, ideas };
  });
  app.get("/ideas/:id/review-packet", async (req, reply) => {
    const p = Id.safeParse(req.params); if (!p.success) return reply.code(400).send({ error: "Invalid request" });
    const pk = cm.packet(p.data.id); if (!pk) return reply.code(404).send({ error: "Idea not found" });
    reply.header("cache-control", "no-store"); return pk;
  });
  app.get("/ideas/:id/reviews", async (req, reply) => {
    const p = Id.safeParse(req.params); if (!p.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store"); return { reviews: cm.reviewsFor(p.data.id).map(cm.viewReview) };
  });
  app.post("/ideas/:id/reviews", async (req, reply) => {
    const p = Id.safeParse(req.params); const b = ReviewBody.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "Invalid review", details: b.success ? undefined : b.error.issues });
    try { const r = cm.addReview(p.data.id, b.data); return reply.code(r.created ? 201 : 200).send({ created: r.created, review: cm.viewReview(r.review) }); }
    catch (e) { return fail(reply, e); }
  });
  app.post("/ideas/:id/promote", async (req, reply) => {
    const p = Id.safeParse(req.params); const b = PromoteBody.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "Invalid request", details: b.success ? undefined : b.error.issues });
    try {
      const r = cm.promote(p.data.id, b.data);
      if (r.needsConfirmation) {
        const c = r.candidate;
        return reply.code(409).send({ needsConfirmation: true, created: false,
          error: `A project named "${c.name}" already exists. Nothing was created. Re-send with linkProjectId to link it, or createNew: true for a new project.`,
          candidateProject: { id: c.id, name: c.name, status: c.status, nextStep: c.next_step ?? null },
          options: { link: { linkProjectId: c.id }, createNew: { createNew: true } } });
      }
      return reply.code(r.created ? 201 : 200).send({ created: r.created, promotion: cm.viewPromotion(r.promotion) });
    }
    catch (e) { return fail(reply, e); }
  });
  app.get("/promotions", async (req, reply) => {
    const q = PromList.safeParse(req.query ?? {}); if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store"); return { promotions: cm.listPromotions(q.data.needsBrief === "1", q.data.limit) };
  });
}
