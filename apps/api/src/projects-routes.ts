// GET /projects?status=, POST /projects, PATCH /projects/:id (soft delete via status "deleted").
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createProjectStore, seedProjects, viewProject, ideaCountsByProject, PROJECT_STATUSES, type Project, type ProjectStatus } from "./projects.js";

const Status = z.enum(PROJECT_STATUSES);
const OpenStatus = z.enum(["all", "open", ...PROJECT_STATUSES]);
const Create = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  status: Status.exclude(["deleted"]).optional(),
  nextStep: z.string().trim().max(500).nullable().optional(),
  repo: z.string().trim().max(300).nullable().optional(),
  localPath: z.string().trim().max(400).nullable().optional(),
});
const Patch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  status: Status.optional(),
  nextStep: z.string().trim().max(500).nullable().optional(),
  repo: z.string().trim().max(300).nullable().optional(),
  localPath: z.string().trim().max(400).nullable().optional(),
}).refine(p => Object.keys(p).length > 0, "empty patch");
const List = z.object({ status: OpenStatus.default("open") });
const Id = z.object({ id: z.string().min(1).max(100) });

export function projectView(p: Project, ideaCount = 0, now = Date.now()) {
  const v = viewProject(p, { now, ideaCount });
  return {
    id: v.id, name: v.name, description: v.description, status: v.status, nextStep: v.next_step, repo: v.repo,
    lastUpdated: v.last_updated, createdAt: v.created_at, lastCommitAt: v.lastCommitAt, commits90d: v.commits90d,
    ideaCount: v.ideaCount, activity: v.activity, recency: v.recency,
  };
}

export async function projectsRoutes(app: FastifyInstance, opts: { db: Database.Database }) {
  seedProjects(opts.db);
  const store = createProjectStore(opts.db);
  const ideas = () => ideaCountsByProject(opts.db);
  app.get("/projects", async (req, reply) => {
    const q = List.safeParse(req.query ?? {}); if (!q.success) return reply.code(400).send({ error: "Invalid request" });
    const counts = store.counts(); const ic = ideas();
    reply.header("cache-control", "no-store");
    return { counts, projects: store.list(q.data.status as ProjectStatus | "all" | "open").map(p => projectView(p, ic.get(p.id) ?? 0)) };
  });
  app.post("/projects", async (req, reply) => {
    const b = Create.safeParse(req.body ?? {}); if (!b.success) return reply.code(400).send({ error: "Invalid project" });
    const p = store.add({ name: b.data.name, description: b.data.description, status: b.data.status, next_step: b.data.nextStep, repo: b.data.repo, local_path: b.data.localPath });
    return reply.code(201).send({ project: projectView(p) });
  });
  app.patch("/projects/:id", async (req, reply) => {
    const p = Id.safeParse(req.params); const b = Patch.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "Invalid request" });
    const t = store.update(p.data.id, {
      name: b.data.name, description: b.data.description, status: b.data.status,
      next_step: b.data.nextStep, repo: b.data.repo, local_path: b.data.localPath,
    });
    if (!t) return reply.code(404).send({ error: "Project not found" });
    return { project: projectView(t, ideaCountsByProject(opts.db).get(t.id) ?? 0) };
  });
}
