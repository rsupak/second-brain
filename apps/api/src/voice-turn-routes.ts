// POST /voice/turn — device-token auth (same global guard as /voice/tts).
// Creates or reuses a voice conversation session and gets Bailey's reply through
// the existing explorer chat pipeline, with a spoken JARVIS persona for general answers.
// Does not modify the AIPI voice service.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createHash } from "node:crypto";
import { createConversationStore } from "./conversations.js";
import { createExplorer, type LLM } from "./voice/explore.js";
import { createSkillStore, ActiveDeepDiveError, SkillExistsError, NotFoundError } from "./skill-jobs.js";
import { createTopicSkillStore } from "./topic-skills.js";
import { CHAT_MODEL } from "./chat-routes.js";
import { PERSONA_SYSTEM, personaFastReply, polishSpoken, wantsDetail } from "./persona.js";
import { detectBotVoiceIntent, answerBotVoice } from "./bot-voice.js";

/** Bailey's phone persona (defined in persona.ts). */
export const JARVIS_SPOKEN_SYSTEM = PERSONA_SYSTEM;

export const VOICE_TURN_MAX_CHARS = 2000;

export type VoiceTurnRuntime = {
  llm?: LLM;
  embed?: (xs: string[]) => Promise<number[][]>;
  generalAnswer?: (q: string) => Promise<string>;
  calendar?: unknown;
  now?: () => number;
  deviceIdForRequest?: (request: FastifyRequest) => string;
  createIdea?: (title: string, content: string) => Promise<{ id: string; title: string }>;
};

let runtime: VoiceTurnRuntime = {};

export function configureVoiceTurn(opts: VoiceTurnRuntime) {
  runtime = { ...runtime, ...opts };
}

export function resetVoiceTurn(opts: VoiceTurnRuntime = {}) {
  runtime = opts;
}

async function defaultLlm(messages: Parameters<LLM>[0], options?: Parameters<LLM>[1]) {
  const { generateResponse } = await import("./ai.js");
  return generateResponse(messages, {
    model: options?.model ?? CHAT_MODEL,
    think: false,
    temperature: options?.temperature ?? 0.3,
    numPredict: options?.numPredict ?? 150,
    numCtx: options?.numCtx ?? 4096,
    ...(options?.format ? { format: options.format } : {}),
    timeoutMs: options?.model ? 300_000 : 60_000,
  });
}

async function defaultEmbed(xs: string[]) {
  return (await import("./ai.js")).embedTexts(xs);
}

async function defaultGeneralAnswer(q: string) {
  const llm = runtime.llm ?? defaultLlm;
  return llm(
    [
      { role: "system", content: JARVIS_SPOKEN_SYSTEM },
      { role: "user", content: q },
    ],
    { numPredict: 150, temperature: 0.3 },
  );
}

export function deviceIdFromAuthorization(authorization: string | undefined): string {
  const raw = authorization ?? "";
  const m = raw.match(/^Bearer\s+(\S+)$/i);
  if (m) return "phone:" + createHash("sha256").update(m[1]!, "utf8").digest("hex").slice(0, 16);
  return "phone:loopback";
}

function deviceIdFromRequest(request: FastifyRequest): string {
  if (runtime.deviceIdForRequest) return runtime.deviceIdForRequest(request);
  return deviceIdFromAuthorization(request.headers.authorization);
}

const Body = z.object({
  sessionId: z.string().min(1).max(100).optional(),
  text: z.string().trim().min(1).max(VOICE_TURN_MAX_CHARS),
});

export async function voiceTurnRoutes(
  app: FastifyInstance,
  opts: { db: Database.Database; createIdea: (title: string, content: string) => Promise<{ id: string; title: string }> },
) {
  const db = opts.db;
  const store = createConversationStore(db);
  const skills = createSkillStore(db);
  const topics = createTopicSkillStore(db);
  const skillResult = (fn: () => any) => {
    try { return { status: 202, body: { ...fn(), status: "pending" } }; }
    catch (e) {
      if (e instanceof NotFoundError) return { status: 404, body: { error: "Idea not found" } };
      if (e instanceof ActiveDeepDiveError) return { status: 409, body: { error: "A deep-dive job is already active for this skill", skillId: e.skillId, activeJobId: e.jobId } };
      if (e instanceof SkillExistsError) return { status: 409, body: { error: "A skill already exists for this topic", skillId: e.skillId } };
      throw e;
    }
  };

  app.post("/voice/turn", async (request, reply) => {
    const parsed = Body.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request" });

    const deviceId = deviceIdFromRequest(request);
    if (parsed.data.sessionId) {
      const existing = store.getSession(parsed.data.sessionId);
      if (!existing || existing.channel !== "voice") {
        return reply.code(404).send({ error: "Voice session not found" });
      }
      if (existing.device_id && existing.device_id !== deviceId) {
        return reply.code(404).send({ error: "Voice session not found" });
      }
    }

    const fast = personaFastReply(parsed.data.text);
    if (fast) { // weather / "what can you do": answered truthfully without the model guessing
      const sid = parsed.data.sessionId ?? store.startSession({ channel: "voice", deviceId }).id;
      store.addTurn(sid, "user", parsed.data.text, "voice");
      store.addTurn(sid, "assistant", fast, "voice");
      return { sessionId: sid, reply: fast };
    }

    // Bot integration questions/commands (promote idea, Company Man's review, bot ideas, project context, briefing):
    // answered from the Second Brain's own data, no model call.
    const botIntent = detectBotVoiceIntent(parsed.data.text);
    const botAnswer = botIntent ? answerBotVoice(db, botIntent, runtime.now ? { now: runtime.now() } : {}) : null;
    if (botAnswer) {
      const sid = parsed.data.sessionId ?? store.startSession({ channel: "voice", deviceId }).id;
      store.addTurn(sid, "user", parsed.data.text, "voice");
      store.addTurn(sid, "assistant", botAnswer, "voice");
      return { sessionId: sid, reply: botAnswer };
    }

    const createIdea = runtime.createIdea ?? opts.createIdea;
    const detail = wantsDetail(parsed.data.text);
    const polish = (s: string) => polishSpoken(s, { detail });
    const ex = createExplorer({
      db,
      model: CHAT_MODEL,
      now: runtime.now,
      log: (...a) => app.log.info(a.map(String).join(" ")),
      embed: async xs => (runtime.embed ?? defaultEmbed)(xs),
      llm: async (m, o) => (runtime.llm ?? defaultLlm)(m, o),
      captureIdea: async c => createIdea(c.split(/\s+/).slice(0, 10).join(" "), c),
      createIdea,
      createSkill: async id => skillResult(() => skills.create(id)),
      createTopicSkill: async (t, s, sid, rel) => skillResult(() => topics.create(t, s, sid, rel ?? null)),
      generalAnswer: q => (runtime.generalAnswer ?? defaultGeneralAnswer)(q),
      ...("calendar" in runtime ? { calendar: runtime.calendar as never } : {}),
      polish,
    });

    try {
      const r = await ex.handle(deviceId, parsed.data.text);
      const spoken = polish(r.reply);
      let sessionId = r.sessionId;
      if (!sessionId) {
        const s = store.startSession({ channel: "voice", deviceId });
        store.addTurn(s.id, "user", parsed.data.text, "voice");
        store.addTurn(s.id, "assistant", spoken, "voice");
        sessionId = s.id;
      }
      return { sessionId, reply: spoken };
    } catch (err) {
      request.log.error(err);
      return reply.code(503).send({ error: "AI response unavailable" });
    }
  });
}
