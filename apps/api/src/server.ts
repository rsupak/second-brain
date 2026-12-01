import Fastify from "fastify";
import { z } from "zod";
import {
  saveMemory,
  searchMemories,
  listMemories
} from "./database.js";
import { chat } from "./chat.js";
import {
  semanticSearch,
  reindexMemories,
  indexMemory
} from "./semantic-memory.js";
import {
  createOriginalIdea,
  listIdeas,
  getIdeaTree,
  getIdea,
  getJob
} from "./ideas.js";
import {
  queueEvaluations,
  listEvaluations,
  queueEvaluationForIdea
} from "./evaluations.js";
import Database from "better-sqlite3";
import { researchRoutes } from "./research-routes.js";
import { skillsRoutes } from "./skills-routes.js";
import { conversationsRoutes } from "./conversations-routes.js";
import { chatRoutes } from "./chat-routes.js";
import { systemStatusRoutes } from "./system-status.js";
import { tasksRoutes } from "./tasks-routes.js";
import { projectsRoutes } from "./projects-routes.js";
import { commandCenterRoutes } from "./command-center.js";
import { addCrossSiteGuard, allowedOrigins } from "./security.js";
import { addDeviceAuthGuard, parseBindHosts } from "./device-auth.js";
import { pairingRoutes } from "./pairing-routes.js";
import { approvalsRoutes } from "./approvals.js";
import { ideaIntakeRoutes } from "./idea-intake.js";
import { projectUpdateRoutes } from "./project-updates.js";
import { onTrackRoutes } from "./on-track.js";
import { companyManRoutes } from "./company-man.js";
import { ttsRoutes } from "./tts-routes.js";
import { voiceTurnRoutes } from "./voice-turn-routes.js";
import { createServer } from "node:http";
import { createResearchJobStore } from "./research-jobs.js";

const app = Fastify({ logger: process.env.SECOND_BRAIN_NO_LISTEN !== "1" });

// Refuse cross-site state-changing requests (see security.ts). Applies to every route.
addCrossSiteGuard(app, allowedOrigins());

app.get("/health", async () => ({
  status: "ok",
  service: "second-brain",
  version: "0.1.0"
}));

app.post("/memories", async (request, reply) => {
  const schema = z.object({
    category: z.string().min(1),
    content: z.string().min(1)
  });

  const result = schema.safeParse(request.body);

  if (!result.success) {
    return reply.code(400).send({
      error: "Invalid memory",
      details: result.error.issues
    });
  }

  const memory = saveMemory(
    result.data.category,
    result.data.content
  );
  
  try {
    await indexMemory(memory);
  } catch (error) {
    request.log.error(error, "Memory indexing failed");
  }
  
  return reply.code(201).send(memory);
});

app.get("/memories", async () => {
  return listMemories();
});

app.get("/memories/search", async (request, reply) => {
  const schema = z.object({
    q: z.string().min(1)
  });

  const result = schema.safeParse(request.query);

  if (!result.success) {
    return reply.code(400).send({
      error: "A search query is required"
    });
  }

  return searchMemories(result.data.q);
});

app.post("/chat", async (request, reply) => {
  const schema = z.object({
    sessionId: z.string().min(1).max(128),
    message: z.string().min(1).max(10000)
  });

  const result = schema.safeParse(request.body);

  if (!result.success) {
    return reply.code(400).send({
      error: "Invalid chat request",
      details: result.error.issues
    });
  }

  try {
    const response = await chat(
      result.data.sessionId,
      result.data.message
    );

    return {
      sessionId: result.data.sessionId,
      response
    };
  } catch (error) {
    request.log.error(error);

    return reply.code(503).send({
      error: "AI response unavailable"
    });
  }
});

app.post("/memories/reindex", async () => {
  return reindexMemories();
});

app.get("/memories/semantic-search", async (request, reply) => {
  const result = z.object({
    q: z.string().min(1)
  }).safeParse(request.query);

  if (!result.success) {
    return reply.code(400).send({
      error: "A search query is required"
    });
  }

  return semanticSearch(result.data.q);
});

// POST /ideas logic, shared with web/voice "make this an idea" (same auto-queueing, same response shape).
function createUserIdea(title: string, content: string, log: { error: (o: unknown, m?: string) => void }, origin = "user") {
  const result = createOriginalIdea(
    title,
    content,
    origin
  );

  // Auto-queue evaluation and research for user-created ideas only (worker child ideas don't pass through here).
  // Additive response fields; failures are logged and never fail the idea creation.
  const extra: { evaluationJobId?: string | null; researchJobId?: string | null } = {};
  if (process.env.AUTO_EVALUATE !== "0") {
    try { extra.evaluationJobId = queueEvaluationForIdea(result.idea.id); }
    catch (error) { log.error(error, "Auto-evaluate queue failed"); extra.evaluationJobId = null; }
  }
  if (process.env.AUTO_RESEARCH !== "0") {
    try { extra.researchJobId = createResearchJobStore(researchDb).enqueue(result.idea.id); }
    catch (error) { log.error(error, "Auto-research queue failed"); extra.researchJobId = null; }
  }

  return { ...result, ...extra };
}

app.post("/ideas", async (request, reply) => {
  const parsed = z.object({
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(10000)
  }).safeParse(request.body);

  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid idea",
      details: parsed.error.issues
    });
  }

  return reply.code(201).send(createUserIdea(parsed.data.title, parsed.data.content, request.log));
});

app.get("/ideas", async () => listIdeas());

app.get("/ideas/:id/tree", async (request, reply) => {
  const { id } = request.params as { id: string };

  if (!getIdea(id)) {
    return reply.code(404).send({ error: "Idea not found" });
  }

  return getIdeaTree(id);
});

app.get("/jobs/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const job = getJob(id);

  if (!job) {
    return reply.code(404).send({ error: "Job not found" });
  }

  return job;
});

app.post("/evaluations/queue", async () => {
  return queueEvaluations();
});

app.get("/evaluations", async () => {
  return listEvaluations();
});

app.get("/evaluations/status", async () => {
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(process.env.BRAIN_DB ?? "./data/brain.sqlite");

  try {
    return db.prepare(`
      SELECT status, COUNT(*) AS count
      FROM evaluation_jobs
      GROUP BY status
    `).all();
  } finally {
    db.close();
  }
});

// Research API + dashboard (own connection; BRAIN_DB honoured, same default path).
const researchDb = new Database(process.env.BRAIN_DB ?? "./data/brain.sqlite");
researchDb.pragma("journal_mode = WAL");
researchDb.pragma("foreign_keys = ON");
researchDb.pragma("busy_timeout = 5000");
app.register(researchRoutes, { db: researchDb });
app.register(skillsRoutes, { db: researchDb });
app.register(conversationsRoutes, { db: researchDb });
app.register(systemStatusRoutes, { db: researchDb });
app.register(tasksRoutes, { db: researchDb });
app.register(projectsRoutes, { db: researchDb });
app.register(commandCenterRoutes, { db: researchDb });
app.register(pairingRoutes, { db: researchDb });
app.register(approvalsRoutes, { db: researchDb });
app.register(projectUpdateRoutes, { db: researchDb });
app.register(onTrackRoutes, { db: researchDb });
app.register(companyManRoutes, { db: researchDb });
app.register(ideaIntakeRoutes, { db: researchDb, getIdea, createIdea: (title, content, origin) => createUserIdea(title, content, app.log, origin) });
app.register(ttsRoutes);
app.register(voiceTurnRoutes, { db: researchDb, createIdea: async (title, content) => { const r = createUserIdea(title, content, app.log); return { id: r.idea.id, title: r.idea.title }; } });
app.register(chatRoutes, { db: researchDb, createIdea: async (title, content) => { const r = createUserIdea(title, content, app.log); return { id: r.idea.id, title: r.idea.title }; } });

addDeviceAuthGuard(app, { db: researchDb });

async function start() {
  const port = Number(process.env.PORT ?? 3333);
  const hosts = parseBindHosts();
  try {
    const [first, ...rest] = hosts;
    await app.listen({ port, host: first });
    // Additional bind addresses (e.g. a tailnet IP) share the same Fastify app; default remains 127.0.0.1 only.
    for (const host of rest) {
      await new Promise<void>((resolve, reject) => {
        const s = createServer((req, res) => app.server.emit("request", req, res));
        s.once("error", reject);
        s.listen(port, host, () => { app.log.info({ host, port }, "extra bind"); resolve(); });
      });
    }
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

export { app };

// Tests import the app with SECOND_BRAIN_NO_LISTEN=1 and use app.inject().
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") start();
