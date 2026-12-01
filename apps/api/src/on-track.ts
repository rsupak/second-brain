// "Keep me on track" briefing (bot-ideas M4, server side). Read-only: never writes, never queues anything.
// GET /briefing/on-track?staleDays=14 combines what already exists: tasks due/overdue (briefingTasks), ideas from the
// bots in the last 24 h and their local expansion state, stalled projects (no update, edit or commit in staleDays),
// what is waiting on Richard (latest bot-reported waitingOn), stuck idea jobs, parked ideas, pending approvals.
// The phone / 7 AM briefing can read or speak `text`. Missing optional tables are treated as empty.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createTaskStore, briefingTasks } from "./tasks.js";
import { createProjectStore, gitActivity } from "./projects.js";
import { recentBotIdeas } from "./idea-intake.js";

const DAY = 86_400_000;
const ACTIVE = new Set(["active", "testing", "blocked"]);
const n = (k: number, one: string, many = one + "s") => `${k} ${k === 1 ? one : many}`;

export function onTrackBriefing(db: Database.Database, opts: { now?: number; staleDays?: number; git?: (p: string | null) => { lastCommitAt: number | null } | null } = {}) {
  const now = opts.now ?? Date.now();
  const staleDays = opts.staleDays ?? 14;
  const has = (t: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
  const git = opts.git ?? ((p: string | null) => gitActivity(p, now));

  const tb = briefingTasks(createTaskStore(db), new Date(now));
  const tasks = { overdue: tb.overdue.map(t => ({ id: t.id, title: t.title, due: t.due_date })), dueToday: tb.dueToday.map(t => ({ id: t.id, title: t.title })), openCount: tb.openCount, text: tb.text };

  const botIdeas = recentBotIdeas(db, { limit: 20, sinceMs: now - DAY })
    .map(i => ({ id: i.id, title: i.title, sourceBot: i.sourceBot, ready: i.ready, score: i.evaluation.score, expansion: i.expansion.status }));

  const latestUpdate = has("project_updates") ? db.prepare(`SELECT created_at, waiting_on, summary FROM project_updates WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`) : null;
  const latestWaiting = has("project_updates") ? db.prepare(`SELECT waiting_on, created_at, source_bot FROM project_updates WHERE project_id = ? AND waiting_on IS NOT NULL AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1`) : null;
  const stalledProjects: { id: string; name: string; status: string; lastActivityAt: number | null; daysQuiet: number | null; nextStep: string | null }[] = [];
  const waitingOn: { projectId: string; project: string; waitingOn: string; at: number; by: string }[] = [];
  for (const p of createProjectStore(db).list("open")) {
    const w = latestWaiting?.get(p.id, now - 30 * DAY) as { waiting_on: string; created_at: number; source_bot: string } | undefined;
    if (w) waitingOn.push({ projectId: p.id, project: p.name, waitingOn: w.waiting_on, at: w.created_at, by: w.source_bot });
    if (!ACTIVE.has(p.status)) continue;
    const u = latestUpdate?.get(p.id) as { created_at: number } | undefined;
    const last = Math.max(u?.created_at ?? 0, p.last_updated ?? 0, git(p.local_path)?.lastCommitAt ?? 0) || null;
    if (last === null || now - last > staleDays * DAY) {
      stalledProjects.push({ id: p.id, name: p.name, status: p.status, lastActivityAt: last, daysQuiet: last === null ? null : Math.floor((now - last) / DAY), nextStep: p.next_step });
    }
  }

  const stuckIdeas = db.prepare(`SELECT i.id, i.title, j.status, j.created_at AS queued FROM ideas i JOIN jobs j ON j.type = 'expand_idea' AND json_extract(j.payload,'$.ideaId') = i.id
    WHERE i.depth = 0 AND i.origin IN ('user','grok-bot') AND (j.status = 'failed' OR (j.status IN ('pending','running') AND j.run_after < ?))
      AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.type='expand_idea' AND json_extract(k.payload,'$.ideaId') = i.id AND k.status = 'completed')
    GROUP BY i.id ORDER BY i.created_at`).all(now - DAY) as { id: string; title: string; status: string }[];

  const scoreJoin = has("idea_evaluations");
  const parked = db.prepare(`SELECT i.id, i.title, i.origin, i.created_at ${scoreJoin ? ", (e.feasibility + e.relevance + e.novelty - e.cost) AS score" : ", NULL AS score"}
    FROM ideas i ${scoreJoin ? "LEFT JOIN idea_evaluations e ON e.idea_id = i.id" : ""}
    WHERE i.depth = 0 AND i.origin IN ('user','grok-bot') AND i.project_id IS NULL AND i.created_at < ?
    ORDER BY score IS NULL, score DESC, i.created_at LIMIT 5`).all(new Date(now - staleDays * DAY).toISOString().slice(0, 19).replace("T", " ")) as { id: string; title: string; score: number | null }[];

  // company-man: status suggestions waiting for Richard, promoted projects waiting for Company Man's brief, fresh reviews.
  const statusSuggestions = has("project_status_suggestions") ? (db.prepare(`SELECT s.id, s.project_id AS projectId, p.name AS project, s.from_status AS fromStatus, s.proposed_status AS proposedStatus, s.source_bot AS sourceBot, s.created_at AS createdAt
    FROM project_status_suggestions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.status = 'pending' ORDER BY s.created_at DESC LIMIT 20`).all() as any[]) : [];
  const awaitingBrief = has("idea_promotions") ? (db.prepare(`SELECT pr.idea_id AS ideaId, p.name AS project, t.id AS taskId, pr.created_at AS promotedAt
    FROM idea_promotions pr JOIN tasks t ON t.id = pr.task_id AND t.status = 'open' LEFT JOIN projects p ON p.id = pr.project_id ORDER BY pr.created_at DESC LIMIT 20`).all() as any[]) : [];
  const recentReviews = has("idea_reviews") ? (db.prepare(`SELECT r.idea_id AS ideaId, i.title, r.verdict, r.priority, r.score, r.created_at AS createdAt
    FROM idea_reviews r JOIN ideas i ON i.id = r.idea_id WHERE r.created_at >= ? ORDER BY r.created_at DESC LIMIT 10`).all(now - DAY) as any[]) : [];

  const approvalsPending = has("approvals") ? (db.prepare(`SELECT count(*) FROM approvals WHERE status = 'pending'`).pluck().get() as number) : 0;

  const parts: string[] = [];
  if (tasks.text) parts.push(tasks.text);
  if (botIdeas.length) parts.push(`${n(botIdeas.length, "new idea")} from your bots in the last day, ${botIdeas.filter(i => i.ready).length} already expanded.`);
  if (waitingOn.length) parts.push(`${n(waitingOn.length, "project")} waiting on you: ${waitingOn.slice(0, 3).map(w => w.project).join(", ")}.`);
  if (stalledProjects.length) parts.push(`${n(stalledProjects.length, "project")} quiet for over ${staleDays} days: ${stalledProjects.slice(0, 3).map(p => p.name).join(", ")}.`);
  if (stuckIdeas.length) parts.push(`${n(stuckIdeas.length, "idea")} stuck in expansion.`);
  if (recentReviews.length) parts.push(`Company Man reviewed ${n(recentReviews.length, "idea")}: ${recentReviews.slice(0, 3).map((r: any) => `${r.title} (${r.verdict})`).join(", ")}.`);
  if (statusSuggestions.length) parts.push(`${n(statusSuggestions.length, "project status change")} waiting for your OK.`);
  if (awaitingBrief.length) parts.push(`${n(awaitingBrief.length, "promoted project")} waiting for Company Man's brief.`);
  if (approvalsPending) parts.push(`${n(approvalsPending, "approval")} pending.`);
  const text = parts.join(" ") || "Nothing needs you right now.";

  return { generatedAt: now, staleDays, text, tasks, botIdeas, waitingOn, stalledProjects, stuckIdeas, parkedIdeas: parked, approvalsPending, statusSuggestions, awaitingBrief, recentReviews };
}

const Q = z.object({ staleDays: z.coerce.number().int().min(3).max(90).default(14) }).strict();

export async function onTrackRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  app.get("/briefing/on-track", async (req, reply) => {
    const q = Q.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    reply.header("cache-control", "no-store");
    return onTrackBriefing(opts.db, { staleDays: q.data.staleDays });
  });
}
