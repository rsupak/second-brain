// POST /voice/turn — device-token auth (same global guard as /voice/tts).
// POST /voice/turn/stream — same turn, as NDJSON: an "early" event with the first sentence of a model-written answer
// as soon as it is safe to speak, then "done" with the full stored reply and the part not yet sent ("rest").
// Both accept "interrupted" ({ reply, heardChars }) when Richard talked over the previous reply (barge-in).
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
import { capReply } from "./voice/filters.js";
import { capabilityGuard, honestyGuard } from "./voice/intent.js";
import { calendarClaimDays } from "./voice/calendar-follow.js";
import { firstSentenceTap, heardPart, interruptNote, isResumePhrase, resumeFrom, type Interrupted, type StreamEvent } from "./voice-stream.js";

/** Bailey's phone persona (defined in persona.ts). */
export const JARVIS_SPOKEN_SYSTEM = PERSONA_SYSTEM;

export const VOICE_TURN_MAX_CHARS = 2000;

export type VoiceTurnRuntime = {
  llm?: LLM;
  embed?: (xs: string[]) => Promise<number[][]>;
  /** [note]: extra system text for this turn (the interruption note), appended to the persona prompt. */
  generalAnswer?: (q: string, history?: ChatTurn[], note?: string) => Promise<string>;
  /** Streaming general answer: [onDelta] gets model text as it is generated. Used only by /voice/turn/stream. */
  generalAnswerStream?: (q: string, history: ChatTurn[], note: string | undefined, onDelta: (piece: string) => void) => Promise<string>;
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

async function defaultGeneralAnswer(q: string, history: ChatTurn[] = [], note?: string) {
  const llm = runtime.llm ?? defaultLlm;
  return llm(
    [
      { role: "system", content: JARVIS_SPOKEN_SYSTEM + (note ?? "") },
      ...history,
      { role: "user", content: q },
    ],
    { numPredict: 150, temperature: 0.3 },
  );
}

/** Streams the same general answer from Ollama (same model, options, keep-alive and inference lock). */
async function defaultGeneralAnswerStream(q: string, history: ChatTurn[], note: string | undefined, onDelta: (piece: string) => void) {
  const { generateResponseStream, voiceKeepAlive } = await import("./ai.js");
  const keepAlive = voiceKeepAlive();
  return generateResponseStream(
    [{ role: "system", content: JARVIS_SPOKEN_SYSTEM + (note ?? "") }, ...history, { role: "user", content: q }],
    { ...(keepAlive ? { keepAlive } : {}), model: CHAT_MODEL, think: false, temperature: 0.3, numPredict: 150, numCtx: 4096, timeoutMs: 60_000 },
    onDelta,
  );
}

/** Can this first sentence be spoken before the rest exists? Only if every whole-reply guard would leave it untouched. */
export function safeEarlySentence(s: string, polish: (t: string) => string): boolean {
  const t = s.trim();
  if (!t || t.length > 300 || /[<>{}\[\]`*#]/.test(t)) return false;
  if (polish(t) !== t) return false;
  if (polishSpoken(t, { maxSentences: MODEL_MAX_SENTENCES, maxWords: MODEL_MAX_WORDS }) !== t) return false;
  if (capReply(t) !== t) return false;
  if (capabilityGuard(t).replaced) return false;
  if (honestyGuard(t, false, "").text !== t) return false;
  if (calendarClaimDays(t).length) return false; // a model guess about a day's calendar is swapped for the real one
  return true;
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
  /** Barge-in: the reply Richard talked over and roughly how many of its characters he heard. */
  interrupted: z.object({
    reply: z.string().max(4000),
    heardChars: z.number().int().min(0).max(100_000),
  }).optional(),
});
type TurnBody = z.infer<typeof Body>;
type TurnResult = { code: number; body: Record<string, unknown>; rest?: string };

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

  /** Validates the session; returns an error response or nothing. */
  const checkSession = (data: TurnBody, deviceId: string): TurnResult | null => {
    if (!data.sessionId) return null;
    const existing = store.getSession(data.sessionId);
    if (!existing || existing.channel !== "voice") return { code: 404, body: { error: "Voice session not found" } };
    if (existing.device_id && existing.device_id !== deviceId) return { code: 404, body: { error: "Voice session not found" } };
    return null;
  };

  async function runTurn(request: FastifyRequest, data: TurnBody, onEarly?: (sentence: string) => void): Promise<TurnResult> {
    // Per-turn stage timing (Dec 1): one structured log line per turn, no utterance text, no schema change.
    const wall0 = Date.now();
    const timing = (path: string, t: Record<string, number> = {}, extra: Record<string, unknown> = {}) => {
      const pick = (k: string) => (typeof t[k] === "number" ? t[k] : undefined);
      app.log.info({ voiceTiming: { path, totalMs: Date.now() - wall0, modelMs: pick("llm"), calendarMs: pick("calendar"), contextMs: pick("context"),
        intentMs: pick("intent"), calendarFresh: pick("calendarFresh") ? true : undefined, calendarClaimReplaced: pick("calendarClaim") ? true : undefined,
        session: resolved ? "continued" : "new", ...extra } }, "voice turn timing");
    };

    const deviceId = deviceIdFromRequest(request);
    const text = data.text;
    // Resolve the session once and use it for every path below: the phone's session if it is still open and not
    // idle, else this device's open non-idle session, else none (a new one is started only when a turn is stored).
    // Turns are never appended to an ended session.
    const nowMs = (runtime.now ?? Date.now)();
    const usable = (s: Session | undefined) => !!s && !s.ended_at && nowMs - s.last_activity_at <= IDLE_MS;
    const fromPhone = data.sessionId ? store.getSession(data.sessionId) : undefined;
    const fromDevice = store.activeForDevice(deviceId);
    const resolved = usable(fromPhone) ? fromPhone : usable(fromDevice) ? fromDevice : undefined;
    const sessionFor = () => resolved?.id ?? store.startSession({ channel: "voice", deviceId }).id;
    const ok = (sessionId: string, reply: string, extra: Record<string, unknown> = {}, rest?: string): TurnResult =>
      ({ code: 200, body: { sessionId, reply, ...extra }, ...(rest !== undefined ? { rest } : {}) });

    // Barge-in: which reply was cut. The stored reply wins when it is the one the phone names (it is the exact text).
    let interrupted: Interrupted | undefined;
    if (data.interrupted) {
      const lastReply = resolved ? [...store.turns(resolved.id)].reverse().find(t => t.role === "assistant")?.text : undefined;
      const claimed = data.interrupted.reply.trim();
      const cut = lastReply && (!claimed || lastReply === claimed || lastReply.startsWith(claimed.slice(0, 40))) ? lastReply : claimed;
      if (cut) interrupted = { reply: cut, heardChars: Math.min(data.interrupted.heardChars, cut.length) };
    }
    const cutInfo = interrupted ? { interrupted: true, heardPct: Math.round((100 * interrupted.heardChars) / Math.max(1, interrupted.reply.length)) } : {};
    if (interrupted && isResumePhrase(text)) {
      // "ok, go on": pick the cut reply back up from the sentence he was hearing.
      const remainder = resumeFrom(interrupted.reply, interrupted.heardChars);
      const reply = remainder || "That was everything I had on that.";
      const sid = sessionFor();
      store.addTurn(sid, "user", text, "voice");
      store.addTurn(sid, "assistant", reply, "voice");
      timing("resume", {}, cutInfo);
      return ok(sid, reply, { resumed: true });
    }
    const note = interrupted ? interruptNote(interrupted) : undefined;
    if (interrupted) app.log.info({ voiceInterrupt: { heard: heardPart(interrupted.reply, interrupted.heardChars).length, of: interrupted.reply.length } }, "voice turn after interruption");

    const fast = personaFastReply(text);
    if (fast) { // weather / "what can you do": answered truthfully without the model guessing
      const sid = sessionFor();
      store.addTurn(sid, "user", text, "voice");
      store.addTurn(sid, "assistant", fast, "voice");
      timing("persona-fast", {}, cutInfo);
      return ok(sid, fast);
    }

    // Bot integration questions/commands (promote idea, Company Man's review, bot ideas, project context, briefing):
    // answered from the Second Brain's own data, no model call.
    const botIntent = detectBotVoiceIntent(text);
    const botAnswer = botIntent ? answerBotVoice(db, botIntent, runtime.now ? { now: runtime.now() } : {}) : null;
    if (botAnswer) {
      const sid = sessionFor();
      store.addTurn(sid, "user", text, "voice");
      store.addTurn(sid, "assistant", botAnswer, "voice");
      timing("bot", {}, { intent: botIntent?.kind, ...cutInfo });
      return ok(sid, botAnswer);
    }

    const createIdea = runtime.createIdea ?? opts.createIdea;
    const detail = wantsDetail(text);
    const polish = (s: string) => polishSpoken(s, { detail });
    let early: string | undefined;
    const llm: LLM = async (m, o) => {
      // After an interruption every spoken (non-JSON) model call learns which reply was cut and how far it got.
      const msgs = note && !o?.format && m[0]?.role === "system" ? [{ ...m[0], content: m[0].content + note }, ...m.slice(1)] : m;
      return (runtime.llm ?? defaultLlm)(msgs, o);
    };
    const tSetup = Date.now();
    const ex = createExplorer({
      db,
      model: CHAT_MODEL,
      now: runtime.now,
      log: (...a) => app.log.info(a.map(String).join(" ")),
      embed: async xs => (runtime.embed ?? defaultEmbed)(xs),
      llm,
      captureIdea: async c => createIdea(c.split(/\s+/).slice(0, 10).join(" "), c),
      createIdea,
      createSkill: async id => skillResult(() => skills.create(id)),
      createTopicSkill: async (t, s, sid, rel) => skillResult(() => topics.create(t, s, sid, rel ?? null)),
      // Model-written general answers: 1-2 sentences unless he asked for detail. On the streaming route the first
      // sentence is sent early when every whole-reply guard would leave it as is.
      generalAnswer: async (q, history) => {
        const streamFn = runtime.generalAnswerStream ?? (runtime.llm || runtime.generalAnswer ? undefined : defaultGeneralAnswerStream);
        const t = onEarly && streamFn
          ? await streamFn(q, history ?? [], note, firstSentenceTap(s1 => {
              if (early === undefined && safeEarlySentence(s1, polish)) { early = s1; onEarly(s1); }
            }))
          : await (runtime.generalAnswer ?? defaultGeneralAnswer)(q, history, note);
        return detail ? t : polishSpoken(t, { maxSentences: MODEL_MAX_SENTENCES, maxWords: MODEL_MAX_WORDS });
      },
      ...("calendar" in runtime ? { calendar: runtime.calendar as never } : {}),
      polish,
    });

    const setupMs = Date.now() - tSetup;
    try {
      const r = await ex.handle(deviceId, text, resolved ? { sessionId: resolved.id } : {});
      const spoken = polish(r.reply);
      let sessionId = r.sessionId;
      if (!sessionId) {
        const s = store.startSession({ channel: "voice", deviceId });
        store.addTurn(s.id, "user", text, "voice");
        store.addTurn(s.id, "assistant", spoken, "voice");
        sessionId = s.id;
      }
      // What is left to say after the early sentence. If a guard changed the reply after the early sentence went
      // out, the whole (correct) reply follows rather than a remainder that no longer fits.
      const rest = early === undefined ? spoken : spoken.startsWith(early) ? spoken.slice(early.length).trim() : spoken;
      if (early !== undefined && !spoken.startsWith(early)) app.log.warn("voice early sentence superseded by the final reply");
      timing("explorer", r.timings, { intent: r.intent, replyChars: spoken.length, early: early !== undefined ? true : undefined, setupMs, ...cutInfo });
      return ok(sessionId, spoken, {}, rest);
    } catch (err) {
      timing("error");
      request.log.error(err);
      return { code: 503, body: { error: "AI response unavailable" } };
    }
  }

  app.post("/voice/turn", async (request, reply) => {
    const parsed = Body.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request" });
    const bad = checkSession(parsed.data, deviceIdFromRequest(request));
    if (bad) return reply.code(bad.code).send(bad.body);
    const r = await runTurn(request, parsed.data);
    return reply.code(r.code).send(r.body);
  });

  app.post("/voice/turn/stream", async (request, reply) => {
    const parsed = Body.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request" });
    const bad = checkSession(parsed.data, deviceIdFromRequest(request));
    if (bad) return reply.code(bad.code).send(bad.body);
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    const send = (e: StreamEvent) => { if (!raw.writableEnded && !raw.destroyed) raw.write(JSON.stringify(e) + "\n"); };
    try {
      const r = await runTurn(request, parsed.data, text => send({ type: "early", text }));
      if (r.code === 200) send({ type: "done", sessionId: String(r.body.sessionId), reply: String(r.body.reply), rest: r.rest ?? String(r.body.reply), ...(r.body.resumed ? { resumed: true } : {}) });
      else send({ type: "error", error: String(r.body.error ?? "AI response unavailable") });
    } catch (err) {
      request.log.error(err);
      send({ type: "error", error: "AI response unavailable" });
    }
    raw.end();
  });
}
