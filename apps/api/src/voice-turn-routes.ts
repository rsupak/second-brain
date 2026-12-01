// POST /voice/turn — device-token auth (same global guard as /voice/tts).
// Creates or reuses a voice conversation session and gets Bailey's reply through
// the existing explorer chat pipeline, with a spoken JARVIS persona for general answers.
// Does not modify the AIPI voice service.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createHash } from "node:crypto";
import { createConversationStore, IDLE_MS, type Session } from "./conversations.js";
import { createExplorer, type LLM, type ChatTurn } from "./voice/explore.js";
import { createSkillStore, ActiveDeepDiveError, SkillExistsError, NotFoundError } from "./skill-jobs.js";
import { createTopicSkillStore } from "./topic-skills.js";
import { CHAT_MODEL } from "./chat-routes.js";
import { PERSONA_SYSTEM, personaFastReply, polishSpoken, wantsDetail, MODEL_MAX_SENTENCES, MODEL_MAX_WORDS } from "./persona.js";
import { detectBotVoiceIntent, answerBotVoice } from "./bot-voice.js";

/** Bailey's phone persona (defined in persona.ts). */
export const JARVIS_SPOKEN_SYSTEM = PERSONA_SYSTEM;

export const VOICE_TURN_MAX_CHARS = 2000;

export type VoiceTurnRuntime = {
  llm?: LLM;
  embed?: (xs: string[]) => Promise<number[][]>;
  generalAnswer?: (q: string, history?: ChatTurn[]) => Promise<string>;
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
  const { generateResponse, voiceKeepAlive } = await import("./ai.js");
  const keepAlive = options?.model ? undefined : voiceKeepAlive(); // only the voice model stays warm
  return generateResponse(messages, {
    ...(keepAlive ? { keepAlive } : {}),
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

async function defaultGeneralAnswer(q: string, history: ChatTurn[] = []) {
  const llm = runtime.llm ?? defaultLlm;
  return llm(
    [
      { role: "system", content: JARVIS_SPOKEN_SYSTEM },
      ...history,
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
  // Same clock as the explorer so turn order and idle checks agree (tests inject runtime.now).
  const store = createConversationStore(db, () => (runtime.now ?? Date.now)());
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
    // Per-turn stage timing (Dec 1): one structured log line per turn, no utterance text, no schema change.
    const wall0 = Date.now();
    const timing = (path: string, t: Record<string, number> = {}, extra: Record<string, unknown> = {}) => {
      const pick = (k: string) => (typeof t[k] === "number" ? t[k] : undefined);
      app.log.info({ voiceTiming: { path, totalMs: Date.now() - wall0, modelMs: pick("llm"), calendarMs: pick("calendar"), contextMs: pick("context"),
        intentMs: pick("intent"), calendarFresh: pick("calendarFresh") ? true : undefined, calendarClaimReplaced: pick("calendarClaim") ? true : undefined,
        session: resolved ? "continued" : "new", ...extra } }, "voice turn timing");
    };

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
    // Resolve the session once and use it for every path below: the phone's session if it is still open and not
    // idle, else this device's open non-idle session, else none (a new one is started only when a turn is stored).
    // Turns are never appended to an ended session.
    const nowMs = (runtime.now ?? Date.now)();
    const usable = (s: Session | undefined) => !!s && !s.ended_at && nowMs - s.last_activity_at <= IDLE_MS;
    const fromPhone = parsed.data.sessionId ? store.getSession(parsed.data.sessionId) : undefined;
    const fromDevice = store.activeForDevice(deviceId);
    const resolved = usable(fromPhone) ? fromPhone : usable(fromDevice) ? fromDevice : undefined;
    const sessionFor = () => resolved?.id ?? store.startSession({ channel: "voice", deviceId }).id;

    const fast = personaFastReply(parsed.data.text);
    if (fast) { // weather / "what can you do": answered truthfully without the model guessing
      const sid = sessionFor();
      store.addTurn(sid, "user", parsed.data.text, "voice");
      store.addTurn(sid, "assistant", fast, "voice");
      timing("persona-fast");
      return { sessionId: sid, reply: fast };
    }

    // Bot integration questions/commands (promote idea, Company Man's review, bot ideas, project context, briefing):
    // answered from the Second Brain's own data, no model call.
    const botIntent = detectBotVoiceIntent(parsed.data.text);
    const botAnswer = botIntent ? answerBotVoice(db, botIntent, runtime.now ? { now: runtime.now() } : {}) : null;
    if (botAnswer) {
      const sid = sessionFor();
      store.addTurn(sid, "user", parsed.data.text, "voice");
      store.addTurn(sid, "assistant", botAnswer, "voice");
      timing("bot", {}, { intent: botIntent?.kind });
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
      // Model-written general answers: 1-2 sentences unless he asked for detail.
      generalAnswer: async (q, history) => {
        const t = await (runtime.generalAnswer ?? defaultGeneralAnswer)(q, history);
        return detail ? t : polishSpoken(t, { maxSentences: MODEL_MAX_SENTENCES, maxWords: MODEL_MAX_WORDS });
      },
      ...("calendar" in runtime ? { calendar: runtime.calendar as never } : {}),
      polish,
    });

    try {
      const r = await ex.handle(deviceId, parsed.data.text, resolved ? { sessionId: resolved.id } : {});
      const spoken = polish(r.reply);
      let sessionId = r.sessionId;
      if (!sessionId) {
        const s = store.startSession({ channel: "voice", deviceId });
        store.addTurn(s.id, "user", parsed.data.text, "voice");
        store.addTurn(s.id, "assistant", spoken, "voice");
        sessionId = s.id;
      }
      timing("explorer", r.timings, { intent: r.intent, replyChars: spoken.length });
      return { sessionId, reply: spoken };
    } catch (err) {
      timing("error");
      request.log.error(err);
      return reply.code(503).send({ error: "AI response unavailable" });
    }
  });
}
