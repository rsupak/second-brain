// Bot idea intake (bot-ideas M1): Grok bots (Bailey first) send ideas from their conversations down to the Second Brain.
// POST /ideas/intake reuses the normal idea-creation path (expand + score + research queue as for POST /ideas), with
// origin 'grok-bot', and records where the idea came from in idea_sources. externalKey makes it idempotent: a repeat
// send returns the existing idea with 200 and queues nothing. POST /ideas itself is unchanged.
// Additive schema only: idea_sources + its indexes are created iff missing; the ideas table is never altered.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";

export const BOT_IDEA_ORIGIN = "grok-bot";

export type IdeaSource = {
  external_key: string;
  idea_id: string;
  source_bot: string;
  conversation_ref: string | null;
  expansion_job_id: string | null;
  evaluation_job_id: string | null;
  research_job_id: string | null;
  captured_at: number;
};

/** Idempotent: CREATE TABLE / INDEX IF NOT EXISTS. Never drops, renames or rewrites existing tables. */
export function ensureIdeaSourceTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS idea_sources (
    external_key TEXT PRIMARY KEY,
    idea_id TEXT NOT NULL,
    source_bot TEXT NOT NULL,
    conversation_ref TEXT,
    expansion_job_id TEXT,
    evaluation_job_id TEXT,
    research_job_id TEXT,
    captured_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idea_sources_idea ON idea_sources(idea_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idea_sources_bot_captured ON idea_sources(source_bot, captured_at DESC)`);
}

export function ideaSourceState(db: Database.Database) {
  const exists = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='idea_sources'`).get();
  return { table: exists, rows: exists ? (db.prepare(`SELECT count(*) FROM idea_sources`).pluck().get() as number) : 0 };
}

export function createIdeaSourceStore(db: Database.Database, now = () => Date.now()) {
  ensureIdeaSourceTables(db);
  return {
    get(key: string): IdeaSource | null {
      return (db.prepare(`SELECT * FROM idea_sources WHERE external_key = ?`).get(key) as IdeaSource | undefined) ?? null;
    },
    /** Inserts the provenance row; returns false (and changes nothing) if the key already exists. */
    record(s: Omit<IdeaSource, "captured_at">): boolean {
      const r = db.prepare(`INSERT INTO idea_sources (external_key, idea_id, source_bot, conversation_ref, expansion_job_id, evaluation_job_id, research_job_id, captured_at)
        VALUES (@external_key, @idea_id, @source_bot, @conversation_ref, @expansion_job_id, @evaluation_job_id, @research_job_id, @captured_at)
        ON CONFLICT(external_key) DO NOTHING`).run({ ...s, captured_at: now() });
      return r.changes === 1;
    },
  };
}

const KEY = /^[\x21-\x7e]+$/; // printable ASCII, no spaces
export const IntakeBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(10000),
  sourceBot: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._:-]*$/),
  conversationRef: z.string().trim().min(1).max(300).nullable().optional(),
  externalKey: z.string().trim().min(3).max(300).regex(KEY),
}).strict();

type CreatedIdea = { idea: { id: string; title: string; content: string; origin: string; created_at: string }; jobId: string; evaluationJobId?: string | null; researchJobId?: string | null };

export type IntakeDeps = {
  db: Database.Database;
  /** The shared POST /ideas logic (createUserIdea in server.ts) with the origin to store. */
  createIdea: (title: string, content: string, origin: string) => CreatedIdea;
  getIdea: (id: string) => unknown;
};

const view = (s: IdeaSource) => ({
  externalKey: s.external_key, sourceBot: s.source_bot, conversationRef: s.conversation_ref, capturedAt: s.captured_at,
  jobs: { expansion: s.expansion_job_id, evaluation: s.evaluation_job_id, research: s.research_job_id },
});

export type RecentBotIdea = {
  id: string; title: string; content: string; createdAt: string; sourceBot: string; conversationRef: string | null; capturedAt: number;
  expansion: { status: string | null; childCount: number };
  evaluation: { status: string | null; score: number | null; summary: string | null };
  research: { status: string | null; findings: number };
  ready: boolean;
};

/** Read-only: newest bot-sent ideas with the state of their local expansion, scoring and research (for the phone card, M2). */
export function recentBotIdeas(db: Database.Database, opts: { limit?: number; sinceMs?: number | null } = {}): RecentBotIdea[] {
  ensureIdeaSourceTables(db);
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
  const has = (t: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
  const hasEval = has("idea_evaluations"), hasEvalJobs = has("evaluation_jobs"), hasFindings = has("research_findings");
  const rows = db.prepare(`SELECT s.*, i.title, i.content, i.created_at AS idea_created FROM idea_sources s JOIN ideas i ON i.id = s.idea_id
    WHERE s.captured_at >= ? ORDER BY s.captured_at DESC, s.rowid DESC LIMIT ?`).all(opts.sinceMs ?? 0, limit) as (IdeaSource & { title: string; content: string; idea_created: string })[];
  const jobStatus = db.prepare(`SELECT status FROM jobs WHERE id = ?`).pluck();
  const children = db.prepare(`SELECT count(*) FROM ideas WHERE parent_id = ?`).pluck();
  const evalRow = hasEval ? db.prepare(`SELECT feasibility, cost, relevance, novelty, summary FROM idea_evaluations WHERE idea_id = ?`) : null;
  const evalJob = hasEvalJobs ? db.prepare(`SELECT status FROM evaluation_jobs WHERE idea_id = ?`).pluck() : null;
  const findings = hasFindings ? db.prepare(`SELECT count(*) FROM research_findings WHERE idea_id = ?`).pluck() : null;
  return rows.map(r => {
    const ev = evalRow?.get(r.idea_id) as { feasibility: number; cost: number; relevance: number; novelty: number; summary: string } | undefined;
    const expansionStatus = r.expansion_job_id ? ((jobStatus.get(r.expansion_job_id) as string | undefined) ?? null) : null;
    const evaluationStatus = ev ? "completed" : ((evalJob?.get(r.idea_id) as string | undefined) ?? null);
    return {
      id: r.idea_id, title: r.title, content: r.content, createdAt: r.idea_created, sourceBot: r.source_bot, conversationRef: r.conversation_ref, capturedAt: r.captured_at,
      expansion: { status: expansionStatus, childCount: children.get(r.idea_id) as number },
      // Same ordering as /evaluations: feasibility + relevance + novelty - cost.
      evaluation: { status: evaluationStatus, score: ev ? ev.feasibility + ev.relevance + ev.novelty - ev.cost : null, summary: ev?.summary ?? null },
      research: { status: r.research_job_id ? ((jobStatus.get(r.research_job_id) as string | undefined) ?? null) : null, findings: (findings?.get(r.idea_id) as number | undefined) ?? 0 },
      ready: expansionStatus === "completed" && evaluationStatus === "completed",
    };
  });
}

const RecentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  sinceHours: z.coerce.number().int().min(1).max(24 * 90).optional(),
}).strict();

// POST /ideas/intake. Same guards as every route (cross-site guard + device token for non-loopback callers).
export async function ideaIntakeRoutes(app: FastifyInstance, opts: IntakeDeps) {
  const sources = createIdeaSourceStore(opts.db);
  app.post("/ideas/intake", async (req, reply) => {
    const b = IntakeBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "Invalid idea", details: b.error.issues });
    const existing = sources.get(b.data.externalKey);
    if (existing) {
      // Repeat send: return what is already there; nothing is created or queued again.
      return reply.code(200).send({ created: false, idea: opts.getIdea(existing.idea_id) ?? null, source: view(existing) });
    }
    const made = opts.createIdea(b.data.title, b.data.content, BOT_IDEA_ORIGIN);
    const row = {
      external_key: b.data.externalKey, idea_id: made.idea.id, source_bot: b.data.sourceBot, conversation_ref: b.data.conversationRef ?? null,
      expansion_job_id: made.jobId ?? null, evaluation_job_id: made.evaluationJobId ?? null, research_job_id: made.researchJobId ?? null,
    };
    if (!sources.record(row)) {
      // Lost a race with another writer for the same key: keep the new idea (no data loss) but report the existing source.
      req.log.warn({ ideaId: made.idea.id, externalKey: b.data.externalKey }, "idea intake: key already recorded; extra idea kept");
      const winner = sources.get(b.data.externalKey)!;
      return reply.code(200).send({ created: false, idea: opts.getIdea(winner.idea_id) ?? null, source: view(winner), extraIdeaId: made.idea.id });
    }
    return reply.code(201).send({
      created: true, idea: made.idea, jobId: made.jobId, evaluationJobId: made.evaluationJobId ?? null, researchJobId: made.researchJobId ?? null,
      source: view(sources.get(b.data.externalKey)!),
    });
  });
  // GET /ideas/intake/recent?limit=10&sinceHours=24 (read-only; phone "From your bots" card).
  app.get("/ideas/intake/recent", async (req, reply) => {
    const q = RecentQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store");
    const sinceMs = q.data.sinceHours ? Date.now() - q.data.sinceHours * 3_600_000 : null;
    const ideas = recentBotIdeas(opts.db, { limit: q.data.limit, sinceMs });
    return { count: ideas.length, ideas };
  });
}
