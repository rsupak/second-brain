// Task routes: GET /tasks?status=open|done|all, POST /tasks {title, due?}, PATCH /tasks/:id {title?, due?, status?}.
// "due" accepts YYYY-MM-DD, a phrase ("tomorrow", "Friday"), or null. Delete = PATCH status "deleted" (soft; rows are kept).
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createTaskStore, parseDue, localYMD, briefingTasks, type Task } from "./tasks.js";

const Due = z.union([z.string().trim().min(1).max(40), z.null()]).optional();
const Create = z.object({ title: z.string().trim().min(1).max(300), due: Due, notes: z.string().max(2000).nullable().optional() });
const Patch = z.object({ title: z.string().trim().min(1).max(300).optional(), due: Due, status: z.enum(["open", "done", "deleted"]).optional(), notes: z.string().max(2000).nullable().optional() })
  .refine(p => Object.keys(p).length > 0, "empty patch");
const List = z.object({ status: z.enum(["open", "done", "deleted", "all"]).default("open") });
const Id = z.object({ id: z.string().min(1).max(100) });

function resolveDue(d: string | null | undefined): string | null | undefined | false {
  if (d === undefined || d === null) return d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return Number.isNaN(Date.parse(d + "T12:00:00Z")) ? false : d;
  return parseDue(d) ?? false;
}
const view = (t: Task, today: string) => ({ id: t.id, title: t.title, notes: t.notes, status: t.status, due: t.due_date, overdue: t.status === "open" && !!t.due_date && t.due_date < today,
  source: t.source, createdAt: t.created_at, updatedAt: t.updated_at, completedAt: t.completed_at });

export async function tasksRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  const store = createTaskStore(opts.db);
  app.get("/tasks", async (req, reply) => {
    const q = List.safeParse(req.query ?? {}); if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    const today = localYMD(); reply.header("cache-control", "no-store");
    return { today, counts: store.counts(today), tasks: store.list(q.data.status).map(t => view(t, today)) };
  });
  app.get("/tasks/briefing", async () => { const b = briefingTasks(store); return { today: b.today, text: b.text, overdue: b.overdue.map(t => view(t, b.today)), dueToday: b.dueToday.map(t => view(t, b.today)), openCount: b.openCount }; });
  app.post("/tasks", async (req, reply) => {
    const b = Create.safeParse(req.body ?? {}); if (!b.success) return reply.code(400).send({ error: "Invalid task" });
    const due = resolveDue(b.data.due); if (due === false) return reply.code(400).send({ error: "Unrecognised due date" });
    const t = store.add(b.data.title, due ?? null, "web", b.data.notes ?? null);
    return reply.code(201).send({ task: view(t, localYMD()) });
  });
  app.patch("/tasks/:id", async (req, reply) => {
    const p = Id.safeParse(req.params); const b = Patch.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "Invalid request" });
    const due = resolveDue(b.data.due); if (due === false) return reply.code(400).send({ error: "Unrecognised due date" });
    const t = store.update(p.data.id, { title: b.data.title, status: b.data.status, notes: b.data.notes, ...(due !== undefined ? { due_date: due } : {}) });
    if (!t) return reply.code(404).send({ error: "Task not found" });
    return { task: view(t, localYMD()) };
  });
}
