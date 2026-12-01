import { withClock, timeFastPath } from "../clock.js";
// Voice idea exploration: open/confirm/switch an idea, recap, grounded answers, notes, skill, evaluation, close + summary.
// Pure helpers (parseIntent, rankIdeas, decideMatch, buildContext, groundSummary) are unit-tested; Explorer wires them to the DB.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { capReply, stripReasoning } from "./filters.js";
import { parseCapture } from "./brain.js";
import { classifyAction, prefilter, honestyGuard, capabilityGuard, INTENT_MIN_CONFIDENCE, type Classified, type TopicReq } from "./intent.js";
import { ensureTopicSkillTables } from "../topic-skills.js";
import { detectTutorToggle, linkedSkills, skillFacts, tutorSystem, finishTutor, stripFooters, stripCode, TUTOR_MODEL, TUTOR_NUM_CTX, TUTOR_NUM_PREDICT, type TutorState, type TutorFact } from "./tutor.js";
import { createConversationStore, loadIdeaVectors, ensureIdeaEmbeddings, IDLE_MS, type ConversationStore, type Session, type Turn } from "../conversations.js";
import { cosine, fromBlob } from "../research.js";
import { createTaskStore, createTaskAgent, type TaskStore } from "../tasks.js";
import { createCalendar, calendarConfigured, calendarTurn, parseCalendarQuery } from "../calendar.js";
import { calendarRoute, calendarClaimDays } from "./calendar-follow.js";

export type Intent =
  | { kind: "capture"; content: string }
  | { kind: "open"; query: string; verb: "open" | "switch"; strong: boolean }
  | { kind: "make_idea" }
  | { kind: "yes" } | { kind: "no" } | { kind: "pick"; index: number }
  | { kind: "note"; text: string }
  | { kind: "skill" } | { kind: "evaluation" } | { kind: "close" }
  | { kind: "question"; text: string };

const WAKE = /^\s*(?:(?:hey|ok|okay)[\s,]+)?(?:(?:bailey|baily|bailie|bailee|bayley|baylee)[\s,.!]+)/i;
const clean = (s: string) => s.replace(WAKE, "").trim();
const bare = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/[.!?,;:]+/g, " ").replace(/\s+/g, " ").trim();

export function parseIntent(raw: string): Intent {
  const cap = parseCapture(raw);
  if (cap) return { kind: "capture", content: cap };
  const text = clean(raw); const b = bare(text);
  let m: RegExpExecArray | null;
  if (/^(?:(?:ok(?:ay)?|so|please) )?(?:make|turn) (?:this|that|it)(?: conversation| chat)? (?:into )?an idea\b|^(?:save|add) (?:this|that) as an idea\b/.test(b)) return { kind: "make_idea" };
  if ((m = /^(?:(?:ok(?:ay)?|now|and) )?(?:switch (?:over )?to|change to|jump to)\s+(.+)$/.exec(b))) return { kind: "open", query: strip(m[1]!), verb: "switch", strong: true };
  if ((m = /^(?:(?:ok(?:ay)?|so|now) )?(?:let'?s|let us|can we|i want to|i'd like to) (?:talk|chat|think) (?:about|through)\s+(.+)$/.exec(b))
   || (m = /^(?:(?:ok(?:ay)?|so) )?(?:let'?s )?(?:go )?back to\s+(.+)$/.exec(b))) return { kind: "open", query: strip(m[1]!), verb: "open", strong: true };
  // Bare "open X" / "resume X" only opens when X matches an idea above threshold; otherwise it is handled as a question.
  if ((m = /^(?:(?:ok(?:ay)?|so) )?(?:let'?s )?(?:open(?: up)?|resume|pick up|continue(?: with)?)\s+(.+)$/.exec(b))) return { kind: "open", query: strip(m[1]!), verb: "open", strong: false };
  if ((m = /^(?:please )?(?:add|at|and|had|take|make|save) (?:a |this )?note(?: that)?\s*[:,\-–—]?\s*(.+)$/i.exec(text.trim()))) return { kind: "note", text: m[1]!.trim() };
  if (/^(?:please )?(?:make|turn) (?:this|it|that)(?: idea)? (?:into )?a skill\b|^(?:add|save) (?:this|it) as a skill\b|^deep dive (?:on )?(?:this|it)\b/.test(b)) return { kind: "skill" };
  if (/\b(?:what(?:'s| is| are) (?:its|the|it's|this idea's) (?:evaluation|scores?|rating)|how (?:did|does) it score|read (?:me )?(?:its|the) (?:evaluation|scores))\b/.test(b)) return { kind: "evaluation" };
  if (/^(?:(?:ok(?:ay)?|alright) )?(?:close(?: (?:it|this|the idea|the session))?|(?:i'm |we're |i am |we are )?done(?: for now)?|that's all(?: for now)?|end (?:the )?session|stop exploring|goodbye|bye)$/.test(b)) return { kind: "close" };
  if (/^(?:yes|yeah|yep|yup|correct|right|exactly|sure|that's (?:it|the one|right)|that one)(?: (?:that's (?:it|the one|right)|please|thanks))?$/.test(b)) return { kind: "yes" };
  if (/^(?:no|nope|nah|not that(?: one)?|neither(?: of them)?|wrong(?: one)?)(?: .*)?$/.test(b) && b.split(" ").length <= 5) return { kind: "no" };
  if ((m = /^(?:the )?(first|second|1st|2nd|one|two|number one|number two)(?: one)?$/.exec(b))) return { kind: "pick", index: /first|1st|one$/.test(m[1]!) ? 0 : 1 };
  return { kind: "question", text };
}
function strip(q: string) { return q.replace(/^(?:the|my|our|that|this) (?:idea (?:about |of )?)?/, "").replace(/ (?:idea|one|again|please)$/, "").trim(); }

// ---------- matching ----------
export type Candidate = { id: string; title: string; contentVec?: ArrayLike<number> | null; titleVecs: ArrayLike<number>[] };
const STOP = new Set("the a an of for with and to in on my our that this idea about real time based".split(" "));
const toks = (s: string) => bare(s).split(" ").filter(w => w.length > 2 && !STOP.has(w)).map(w => w.replace(/s$/, ""));
export function lexical(query: string, title: string) { const q = toks(query); if (!q.length) return 0; const t = new Set(toks(title)); return q.filter(w => t.has(w)).length / q.length; }
export function rankIdeas(query: string, qv: ArrayLike<number>, cands: Candidate[]) {
  return cands.map(c => {
    const sims = [c.contentVec ? cosine(qv, c.contentVec) : -1, ...c.titleVecs.map(v => cosine(qv, v))];
    const sem = Math.max(...sims), lex = lexical(query, c.title);
    return { id: c.id, title: c.title, score: Number((0.8 * sem + 0.2 * lex).toFixed(4)), sem: Number(sem.toFixed(4)), lex };
  }).sort((a, b) => b.score - a.score);
}
export const MATCH = { confident: Number(process.env.VOICE_MATCH_CONFIDENT ?? 0.6), margin: Number(process.env.VOICE_MATCH_MARGIN ?? 0.05), floor: Number(process.env.VOICE_MATCH_FLOOR ?? 0.42) };
export function decideMatch(ranked: Array<{ id: string; title: string; score: number }>, t = MATCH): { kind: "confident" | "ambiguous" | "none"; top: typeof ranked } {
  const [a, b] = ranked;
  if (!a || a.score < t.floor) return { kind: "none", top: [] };
  if (a.score >= t.confident && (!b || a.score - b.score >= t.margin)) return { kind: "confident", top: ranked.slice(0, 2) };
  return { kind: "ambiguous", top: ranked.slice(0, 2).filter(x => x.score >= t.floor) };
}
export const QUERY_PREFIX = "Instruct: Given a spoken request, retrieve the matching idea\nQuery: ";

const content = (s: string) => toks(s).filter(w => w.length > 3);
// ---------- context ----------
// Facts below this similarity to the question are left out, so weakly related findings are not cited as "your research".
export const FACT_MIN_SIM = Number(process.env.VOICE_FACT_MIN_SIM ?? 0.45);
export type Fact = { tag: string; text: string; source: "research" | "skill"; sim: number };
export type IdeaContext = { title: string; content: string; evaluation: null | { feasibility: number; cost: number; relevance: number; novelty: number; summary: string }; facts: Fact[]; recent: Turn[]; summary: string | null };
export function buildContext(ctx: IdeaContext, question: string, mode: "voice" | "web" = "voice") {
  const e = ctx.evaluation;
  const lines = [`IDEA: ${ctx.title}`, `DESCRIPTION: ${ctx.content.slice(0, 700)}`];
  if (e) lines.push(`EVALUATION (1-5, cost 5 = cheapest): feasibility ${e.feasibility}, cost ${e.cost}, relevance ${e.relevance}, novelty ${e.novelty}. ${e.summary.slice(0, 300)}`);
  if (ctx.summary) lines.push(`EARLIER CONVERSATIONS: ${ctx.summary}`);
  if (ctx.facts.length) lines.push("VERIFIED FACTS FROM RICHARD'S RESEARCH:", ...ctx.facts.map(f => `[${f.tag}] ${f.text}`));
  if (ctx.recent.length) lines.push("RECENT CONVERSATION:", ...ctx.recent.map(t => `${t.role === "note" ? "NOTE" : t.role === "user" ? "Richard" : "Bailey"} (${t.channel}): ${stripCode(t.text).slice(0, 300)}`));
  const system = "You are Bailey, Richard's local assistant. You are exploring one of Richard's ideas with him. " +
    (mode === "voice" ? "Answer in one to three short spoken sentences, plain text only." : "This is a text chat: answer in up to three short paragraphs of plain text (no markdown, no tables).") + " Use the context below. When you use a verified fact, put its tag such as [F1] right after it. " +
    "Do not invent research results; if the context doesn't cover the question, say so briefly and give a short general answer.\n\n" + lines.join("\n");
  return { system, user: question, factTags: ctx.facts.map(f => f.tag) };
}
/** A cited fact counts as used only if the citing sentence actually shares content words with it. */
export function citationUsed(sentence: string, fact: string, min = Number(process.env.VOICE_CITE_MIN_OVERLAP ?? 0.25)) {
  const f = new Set(content(fact)); const w = [...new Set(content(sentence.replace(/\[[^\]]*\]/g, " ")))];
  const shared = w.filter(x => f.has(x)).length;
  return shared >= 2 && shared / Math.max(1, Math.min(w.length, f.size)) >= min;
}
/** Strips [F#] tags; says what the answer is based on only when a cited fact is verifiably used by its sentence. */
export function finishGrounded(raw: string, facts: Fact[], opts: { cap?: boolean } = {}) {
  const used: string[] = [];
  for (const sent of raw.match(/[^.!?]+[.!?]*(?:\s*\[[^\]]*\])?/g) ?? []) {
    for (const m of sent.matchAll(/\[((?:F\d+(?:,\s*)?)+)\]/g)) for (const tag of m[1]!.split(/,\s*/)) {
      const f = facts.find(x => x.tag === tag);
      if (f && !used.includes(tag) && citationUsed(sent, f.text)) used.push(tag);
    }
  }
  let text = raw.replace(/\s*\[(?:F\d+(?:,\s*)?)+\]/g, "").replace(/\s*\[[A-Z][A-Z0-9 ,_-]*\]/g, "") /* stray [IDEA]-style labels */.replace(/\s+([.,!?])/g, "$1").trim();
  if (used.length && !/\b(research|based on|according to|findings?|sources?)\b/i.test(text)) {
    const kinds = new Set(used.map(t => facts.find(f => f.tag === t)!.source));
    text = `${kinds.has("research") ? "From your research" : "From the skill write-up"}: ${text}`;
  }
  return { text: opts.cap === false ? text : capReply(text), used };
}

// ---------- summary grounding ----------
/** Keeps only sentences whose content words mostly appear in the source (transcript + previous summary). */
export function groundSummary(summary: string, source: string, minOverlap = 0.5) {
  const src = new Set(content(source)); const kept: string[] = [], dropped: string[] = [];
  for (const s of (summary.match(/[^.!?]+[.!?]*/g) ?? []).map(x => x.trim()).filter(Boolean)) {
    const w = content(s); const ov = w.length ? w.filter(x => src.has(x)).length / w.length : 0;
    (ov >= minOverlap ? kept : dropped).push(s);
  }
  return { text: kept.join(" "), kept, dropped };
}

// ---------- Explorer ----------
export type LLM = (messages: Array<{ role: "system" | "user" | "assistant"; content: string }>, opts?: { numPredict?: number; temperature?: number; format?: "json"; model?: string; numCtx?: number }) => Promise<string>;
export type ExplorerDeps = {
  db: Database.Database; embed: (xs: string[]) => Promise<number[][]>; llm: LLM; model: string;
  captureIdea: (content: string) => Promise<{ id: string; title: string }>;
  createSkill: (ideaId: string) => Promise<{ status: number; body: any }>;
  /** Existing POST /ideas logic (auto-queues expansion, evaluation, research). */
  createIdea: (title: string, content: string) => Promise<{ id: string; title: string }>;
  /** Topic skill (no parent idea of Richard's): POST /skills/topic logic. */
  createTopicSkill: (topic: string, seed: string, sessionId: string | null, relatedIdeaId?: string | null) => Promise<{ status: number; body: any }>;
  /** General (no idea open) answer. [history] = recent turns of this voice session, oldest first (see voiceHistory). */
  generalAnswer: (q: string, history?: ChatTurn[]) => Promise<string>;
  now?: () => number; log?: (...a: unknown[]) => void; idleMs?: number;
  /** Read-only calendar (null = not configured). Default: created when GOOGLE_FAMILY_ICS_URL is set. */
  calendar?: ReturnType<typeof createCalendar> | null;
  /** Optional spoken-reply polish for voice turns (the phone channel passes Bailey's persona). Must be idempotent.
   *  Applied to assistant voice turns as they are stored; the caller applies the same function to the returned reply. */
  polish?: (reply: string) => string;
};
type Pending = { kind: "confirm" | "choose"; candidates: Array<{ id: string; title: string }> }
  | { kind: "save_idea"; draft: IdeaDraft } | { kind: "save_skill"; proposal: SkillProposal; proposals?: SkillProposal[] };
export type IdeaDraft = { title: string; content: string };
export type SkillProposal = { mode: "idea" | "topic"; topic: string; seed: string; ideaId: string | null; ideaTitle: string | null; fit: number | null; relatedIdeaId?: string | null; relatedIdeaTitle?: string | null };
/** A named topic counts as "the idea itself" only when it is (nearly) the idea; otherwise it is its own topic skill linked to the idea. */
export const IDEA_SELF_FIT = Number(process.env.IDEA_SELF_FIT_MIN_SIM ?? 0.85);
const normT = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function isIdeaItself(name: string, ideaTitle: string, fit: number | null): boolean {
  const n = normT(name), t = normT(ideaTitle);
  if (!n) return true;
  if (/^(this|the|my) (idea|project|app|application)( itself)?$/.test(n) || n === "it" || n === "this") return true;
  if (n === t || (n.length >= 12 && t.includes(n)) || (t.length >= 12 && n.includes(t))) return true;
  return fit !== null && fit >= IDEA_SELF_FIT;
}
/** Topic-agnostic research guidance; the deep dive reads it from the seed text. */
export const SOURCE_HINT = "Prefer primary sources: official documentation, specifications and practical reference or how-to material for this topic, with concrete usage details.";
export const SKILL_FIT = Number(process.env.SKILL_FIT_MIN_SIM ?? 0.6);
const KEYWORD = /\b(make|turn) (this|that|it)\b.*\b(an idea|a skill)\b|\badd this as a skill\b/i;
export function parseJsonObject(s: string): any { const m = /\{[\s\S]*\}/.exec(s); if (!m) return null; try { return JSON.parse(m[0]); } catch { return null; } }
export type ChatTurn = { role: "user" | "assistant"; content: string };
/** Voice history limits: about 8 turns, 600 chars each, 3000 chars total (fits the 4096-token voice context). */
export const VOICE_HISTORY = {
  turns: Number(process.env.VOICE_HISTORY_TURNS ?? 8),
  perTurn: Number(process.env.VOICE_HISTORY_TURN_CHARS ?? 600),
  total: Number(process.env.VOICE_HISTORY_TOTAL_CHARS ?? 3000),
};
/** Recent user/assistant turns as chat messages, oldest first. Notes are dropped; long turns are cut; the oldest
 *  turns are dropped first to fit the total. Never starts with an assistant turn (models expect user first). */
export function voiceHistory(turns: Turn[], lim = VOICE_HISTORY): ChatTurn[] {
  let out = turns.filter(t => (t.role === "user" || t.role === "assistant") && t.text.trim())
    .slice(-lim.turns).map(t => ({ role: t.role as "user" | "assistant", content: t.text.length > lim.perTurn ? t.text.slice(0, lim.perTurn).trimEnd() + "…" : t.text }));
  while (out.length && out.reduce((n, t) => n + t.content.length, 0) > lim.total) out = out.slice(1);
  while (out.length && out[0]!.role === "assistant") out = out.slice(1);
  return out;
}
/** "what about tomorrow" right after a calendar question becomes that calendar question for the new day. */
export function calendarFollowUp(text: string, prevUser: string | undefined): string | null {
  if (!prevUser || !parseCalendarQuery(prevUser)) return null;
  const m = /^(?:and |ok(?:ay)? |so |hmm,? )?(?:what|how) about (today|tonight|tomorrow|this week|the week|this weekend|the weekend|(?:on )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\s*\??$/i.exec(text.trim().replace(/[.!]+$/, ""));
  return m ? `what's on ${m[1]!.toLowerCase()}` : null;
}
export type Reply = { reply: string; emotion: "neutral" | "happy" | "sad"; intent: string; sessionId?: string; ideaId?: string | null; timings?: Record<string, number> };

export function createExplorer(d: ExplorerDeps) {
  ensureTopicSkillTables(d.db); // skill_idea_links (idempotent)
  const now = d.now ?? Date.now, log = d.log ?? (() => {}), idleMs = d.idleMs ?? IDLE_MS;
  { const rawLlm = d.llm; d = { ...d, llm: (m, o) => rawLlm(withClock(m, new Date(now())), o) }; } // every prompt knows the local date/time
  const baseStore: ConversationStore = createConversationStore(d.db, now);
  const polish = d.polish;
  const store: ConversationStore = polish
    ? { ...baseStore, addTurn: (sid, role, text, channel) => baseStore.addTurn(sid, role, role === "assistant" && channel === "voice" ? polish(text) : text, channel) }
    : baseStore;
  const taskStore: TaskStore = createTaskStore(d.db, now); // creates the tasks table if missing (additive)
  const tasks = createTaskAgent(taskStore, { now });
  const calendar = d.calendar !== undefined ? d.calendar : calendarConfigured() ? createCalendar({ now, log }) : null;
  const titleVecCache = new Map<string, number[]>(); const factVecCache = new Map<string, number[]>();
  const h = (s: string) => createHash("sha1").update(s).digest("hex");
  const pendingSummaries = new Set<Promise<unknown>>();

  async function cachedEmbed(texts: string[], cache: Map<string, number[]>) {
    const miss = [...new Set(texts.filter(t => !cache.has(h(t))))];
    if (miss.length) (await d.embed(miss)).forEach((v, i) => cache.set(h(miss[i]!), v));
    return texts.map(t => cache.get(h(t))!);
  }
  async function candidates(): Promise<Candidate[]> {
    const ideas = d.db.prepare(`SELECT id, title FROM ideas`).all() as Array<{ id: string; title: string }>;
    const vecs = loadIdeaVectors(d.db);
    const skills = d.db.prepare(`SELECT s.idea_id, s.title FROM skills s UNION ALL SELECT l.idea_id, s.title FROM skill_idea_links l JOIN skills s ON s.id = l.skill_id`).all() as Array<{ idea_id: string; title: string }>; // linked topic skills help recall the idea
    const titleVecs = await cachedEmbed([...ideas.map(i => i.title), ...skills.map(s => s.title)], titleVecCache);
    return ideas.map((i, k) => ({ id: i.id, title: i.title, contentVec: vecs.get(i.id) ?? null,
      titleVecs: [titleVecs[k]!, ...skills.flatMap((s, j) => s.idea_id === i.id ? [titleVecs[ideas.length + j]!] : [])] }));
  }
  async function match(query: string) {
    const [qv] = await d.embed([QUERY_PREFIX + query]);
    const ranked = rankIdeas(query, qv!, await candidates());
    return { ...decideMatch(ranked), ranked };
  }
  const ideaTitle = (id: string) => (d.db.prepare(`SELECT title FROM ideas WHERE id = ?`).pluck().get(id) as string | undefined) ?? "that idea";

  async function loadContext(ideaId: string, question: string, k = 4): Promise<IdeaContext> {
    const idea = d.db.prepare(`SELECT title, content FROM ideas WHERE id = ?`).get(ideaId) as { title: string; content: string };
    const evaluation = (d.db.prepare(`SELECT feasibility, cost, relevance, novelty, summary FROM idea_evaluations WHERE idea_id = ?`).get(ideaId) as IdeaContext["evaluation"]) ?? null;
    const research = (d.db.prepare(`SELECT claim FROM research_findings WHERE idea_id = ? AND verified = 1`).pluck().all(ideaId) as string[]).map(t => ({ text: t, source: "research" as const }));
    const skill = (d.db.prepare(`SELECT f.claim FROM skill_findings f JOIN skills s ON s.id = f.skill_id AND f.version = s.version WHERE (s.idea_id = ? OR s.id IN (SELECT skill_id FROM skill_idea_links WHERE idea_id = ?)) AND f.verified = 1`).pluck().all(ideaId, ideaId) as string[]).map(t => ({ text: t, source: "skill" as const }));
    const all = [...research, ...skill];
    let facts: Fact[] = [];
    if (all.length) {
      const [qv] = await d.embed([question]); const fv = await cachedEmbed(all.map(f => f.text), factVecCache);
      facts = all.map((f, i) => ({ ...f, sim: cosine(qv!, fv[i]!) })).filter(f => f.sim >= FACT_MIN_SIM).sort((a, b) => b.sim - a.sim).slice(0, k).map((f, i) => ({ ...f, tag: `F${i + 1}` }));
    }
    return { title: idea.title, content: idea.content, evaluation, facts, recent: store.recentForIdea(ideaId, 6), summary: store.getSummary(ideaId)?.summary ?? null };
  }

  async function recap(ideaId: string): Promise<string> {
    const title = ideaTitle(ideaId); const summary = store.getSummary(ideaId)?.summary; const recent = store.recentForIdea(ideaId, 6);
    if (!summary && !recent.length) return capReply(`Okay, ${title}. We haven't talked about this one yet. What would you like to explore?`);
    const raw = await d.llm([{ role: "system", content: "You are Bailey, a voice assistant. In one or two short spoken sentences, remind Richard where you left off on this idea. Use only the notes below; plain text, no lists." },
      { role: "user", content: `IDEA: ${title}\n${summary ? `SUMMARY: ${summary}\n` : ""}LAST MESSAGES:\n${recent.map(t => `${t.role === "note" ? "NOTE" : t.role === "user" ? "Richard" : "Bailey"} (${t.channel}): ${stripCode(t.text).slice(0, 300)}`).join("\n")}` }],
      { numPredict: 90, temperature: 0.3 });
    const tutored = d.db.prepare(`SELECT json_extract(state, '$.tutor.stack') FROM conversation_sessions WHERE idea_id = ? AND json_extract(state, '$.tutor.turns') > 0 ORDER BY last_activity_at DESC LIMIT 1`).pluck().get(ideaId) as string | undefined;
    const st: string[] = tutored ? JSON.parse(tutored) : [];
    return capReply(`Okay, ${title}. ${capReply(raw, 2, 220)}`) + (tutored !== undefined ? ` You also had a coding tutor session in the web chat${st.length ? ` on ${st.join(" and ")}` : ""}; the code is on the dashboard.` : "");
  }

  async function summarize(sessionId: string) {
    const s = store.getSession(sessionId); if (!s?.idea_id) return null;
    const turns = store.turns(sessionId).filter(t => t.role !== "assistant" || t.text.length > 0);
    if (!turns.some(t => t.role === "user" || t.role === "note")) return null;
    const prev = store.getSummary(s.idea_id)?.summary ?? "";
    const transcript = turns.map(t => `${t.role === "note" ? "NOTE" : t.role === "user" ? "Richard" : "Bailey"}: ${stripCode(t.text).slice(0, 1500)}`).join("\n");
    const raw = await d.llm([{ role: "system", content: "Update the running summary of Richard's conversations about one idea. At most four plain sentences: what was discussed, notes he added, decisions and open questions. " +
      "Use only facts stated in the previous summary or the transcript; do not add anything new. Write about Richard in the third person." },
      { role: "user", content: `IDEA: ${ideaTitle(s.idea_id)}\nPREVIOUS SUMMARY: ${prev || "(none)"}\nTRANSCRIPT:\n${transcript}` }], { numPredict: 200, temperature: 0.2 });
    const g = groundSummary(raw.replace(/\s+/g, " ").trim(), `${ideaTitle(s.idea_id)} ${prev} ${transcript}`);
    if (g.dropped.length) log("summary dropped ungrounded", JSON.stringify(g.dropped));
    const text = g.text || prev;
    if (text) store.putSummary(s.idea_id, text, d.model, sessionId);
    return { summary: text, dropped: g.dropped };
  }
  function endSession(s: Session, reason: string) {
    if (!store.endSession(s.id, reason)) return;
    const p = summarize(s.id).catch(e => log("summary failed", e)).finally(() => pendingSummaries.delete(p)); pendingSummaries.add(p);
  }
  function sweepIdle() { for (const s of store.idleSessions(idleMs)) { log("session idle timeout", s.id); endSession(s, "timeout"); } }

  const speaker = (t: Turn) => t.role === "note" ? "NOTE" : t.role === "user" ? "Richard" : "Bailey";
  const transcriptOf = (sessionId: string, max = 16) => store.turns(sessionId).filter(t => !(t.role === "user" && KEYWORD.test(t.text))).slice(-max);

  /** gemma4 drafts an idea from the conversation; sentences not grounded in what was said are dropped. */
  async function draftIdea(sessionId: string): Promise<IdeaDraft | null> {
    const turns = transcriptOf(sessionId); if (!turns.some(t => t.role === "user" || t.role === "note")) return null;
    const src = turns.map(t => `${speaker(t)}: ${t.text}`).join("\n");
    const raw = await d.llm([{ role: "system", content: "Extract ONE new idea Richard is proposing in this conversation. Reply with JSON only: {\"title\": \"<at most 10 words>\", \"description\": \"<2 to 4 sentences>\"}. " +
      "Use only what was said in the conversation; do not add features, numbers or claims that were not mentioned." }, { role: "user", content: src }], { numPredict: 250, temperature: 0.2 });
    const j = parseJsonObject(raw); const title = String(j?.title ?? "").replace(/\s+/g, " ").trim().replace(/[.]+$/, "").slice(0, 120);
    const g = groundSummary(String(j?.description ?? "").replace(/\s+/g, " ").trim(), src, 0.5);
    if (g.dropped.length) log("idea draft dropped ungrounded", JSON.stringify(g.dropped));
    if (!title || !g.text) return null;
    return { title, content: g.text };
  }

  /** Extracts the topic; uses the active idea when the topic fits it (embedding similarity), else a topic skill. */
  async function proposeSkill(sessionId: string): Promise<SkillProposal | null> {
    const s = store.getSession(sessionId); if (!s) return null;
    const turns = transcriptOf(sessionId);
    const ideaRow = s.idea_id ? d.db.prepare(`SELECT id, title, content FROM ideas WHERE id = ?`).get(s.idea_id) as { id: string; title: string; content: string } : undefined;
    if (!turns.some(t => t.role === "user" || t.role === "note")) {
      return ideaRow ? { mode: "idea", topic: ideaRow.title, seed: ideaRow.content, ideaId: ideaRow.id, ideaTitle: ideaRow.title, fit: 1 } : null;
    }
    const src = turns.map(t => `${speaker(t)}: ${t.text}`).join("\n");
    const raw = await d.llm([{ role: "system", content: "What topic should a deep-dive research write-up cover, based on this conversation? Reply with JSON only: {\"topic\": \"<3 to 8 word topic title>\", \"seed\": \"<2 to 3 sentences describing what to research, using only what was said>\"}." },
      { role: "user", content: (ideaRow ? `ACTIVE IDEA: ${ideaRow.title}\n` : "") + src }], { numPredict: 200, temperature: 0.2 });
    const j = parseJsonObject(raw); const topic = String(j?.topic ?? "").replace(/\s+/g, " ").trim().replace(/[.]+$/, "").slice(0, 120);
    const seed = groundSummary(String(j?.seed ?? "").replace(/\s+/g, " ").trim(), (ideaRow ? `${ideaRow.title} ${ideaRow.content} ` : "") + src, 0.5).text || topic;
    if (!topic) return null;
    let fit: number | null = null;
    if (ideaRow) {
      const iv = loadIdeaVectors(d.db).get(ideaRow.id); const [tv] = await d.embed([`${topic}\n${seed}`]);
      fit = iv ? Number(cosine(tv!, iv).toFixed(3)) : null;
    }
    const useIdea = !!ideaRow && fit !== null && fit >= SKILL_FIT;
    return { mode: useIdea ? "idea" : "topic", topic, seed, ideaId: useIdea ? ideaRow!.id : null, ideaTitle: useIdea ? ideaRow!.title : null, fit,
      relatedIdeaId: !useIdea && ideaRow ? ideaRow.id : null, relatedIdeaTitle: !useIdea && ideaRow ? ideaRow.title : null };
  }

  /** Confirmed idea draft -> existing POST /ideas logic; links the session (and attaches it if it had no idea). */
  async function confirmIdea(sessionId: string, draft: IdeaDraft) {
    const r = await d.createIdea(draft.title.slice(0, 200), draft.content.slice(0, 10000));
    store.link(sessionId, "created_idea", r.id);
    return r;
  }
  async function confirmSkill(sessionId: string, p: SkillProposal) {
    const r = p.mode === "idea" && p.ideaId ? await d.createSkill(p.ideaId) : await d.createTopicSkill(p.topic, p.seed, sessionId, p.relatedIdeaId ?? null);
    const skillId = r.body?.skillId as string | undefined;
    if (r.status === 202 && skillId) store.link(sessionId, p.mode === "idea" ? "queued_skill" : "created_topic_skill", skillId);
    return r;
  }
  const skillReply = (r: { status: number; body: any }, p: SkillProposal) => r.status === 202 ? `Okay, I queued a deep dive on ${p.mode === "idea" ? p.ideaTitle : p.topic}. It takes about five minutes.`
    : r.status === 409 ? (r.body?.activeJobId ? "A deep dive on that is already running." : "That's already a skill. You can refresh it from the dashboard.") : "Sorry, I couldn't queue the deep dive.";

  /** One proposal per named topic. Topics that don't fit the open idea (similarity rule) become topic skills;
   *  the user's purpose note is written into the seed text, which the deep dive uses as its focus. */
  async function topicProposals(sessionId: string, topics: TopicReq[]): Promise<SkillProposal[]> {
    const s = store.getSession(sessionId);
    const ideaRow = s?.idea_id ? d.db.prepare(`SELECT id, title FROM ideas WHERE id = ?`).get(s.idea_id) as { id: string; title: string } : undefined;
    let iv = ideaRow ? loadIdeaVectors(d.db).get(ideaRow.id) : undefined;
    if (ideaRow && !iv) { await ensureIdeaEmbeddings(d.db, d.embed); iv = loadIdeaVectors(d.db).get(ideaRow.id); } // ideas added after the backfill
    const vecs = iv ? await d.embed(topics.map(t => `${t.name}\n${t.note ?? ""}`)) : [];
    return topics.map((t, i) => {
      const fit = iv ? Number(cosine(vecs[i]!, iv).toFixed(3)) : null;
      // Named topics are their own skills (linked to the open idea) unless the topic really is the idea itself.
      const useIdea = !!ideaRow && isIdeaItself(t.name, ideaRow.title, fit);
      const seed = `${t.name}.` + (t.note ? ` Focus: ${t.note.replace(/[.\s]+$/, "")}.` : "") + (ideaRow ? ` Context: Richard wants this for his idea "${ideaRow.title}".` : "") + ` ${SOURCE_HINT}`;
      return { mode: useIdea ? "idea" : "topic", topic: useIdea ? ideaRow!.title : t.name, seed, ideaId: useIdea ? ideaRow!.id : null, ideaTitle: useIdea ? ideaRow!.title : null, fit,
        relatedIdeaId: !useIdea && ideaRow ? ideaRow.id : null, relatedIdeaTitle: !useIdea && ideaRow ? ideaRow.title : null } as SkillProposal;
    });
  }
  /** Real state for "are you adding X?": skills by title, drafts offered in this session, links. */
  function actionStatus(sessionId: string, topics: TopicReq[]): string {
    const s = store.getSession(sessionId); const offered: SkillProposal[] = (s?.state ? JSON.parse(s.state).offered : null) ?? [];
    const names = topics.length ? topics.map(t => t.name) : offered.map(o => o.topic);
    if (!names.length) {
      const links = store.links(sessionId).filter(l => l.kind !== "attached_idea");
      return links.length ? `In this conversation I've queued or created ${links.length} item(s): ${links.map(l => l.kind.replace(/_/g, " ")).join(", ")}.` : "I haven't added or saved anything in this conversation. Say, for example, “add Flutter as a skill” and I'll draft it for you to confirm.";
    }
    const findSkill = d.db.prepare(`SELECT s.title, s.status FROM skills s WHERE lower(s.title) = lower(?) OR lower(s.title) LIKE '%' || lower(?) || '%' LIMIT 1`);
    return names.map(n => {
      const sk = findSkill.get(n, n) as { title: string; status: string } | undefined;
      if (sk) return `${n}: yes, the skill "${sk.title}" exists (${sk.status === "ready" ? "ready" : sk.status === "failed" ? "its deep dive failed" : "deep dive " + sk.status}).`;
      if (offered.some(o => o.topic.toLowerCase() === n.toLowerCase())) return `${n}: not yet. There's a draft waiting for you to confirm.`;
      return `${n}: no, I haven't added it. Say “add ${n} as a skill” and I'll draft it for you to confirm.`;
    }).join("\n");
  }
  /** Exact phrases first, then the contextual classifier (only when the prefilter matches). */
  async function detectAction(sessionId: string | null, text: string, exact: Intent): Promise<Classified> {
    if (exact.kind === "make_idea") return { intent: "make_idea", topics: [], confidence: 1, clarify: null, via: "regex" };
    if (exact.kind === "skill") return { intent: "add_skill", topics: [], confidence: 1, clarify: null, via: "regex" };
    if (exact.kind !== "question" || !prefilter(text)) return { intent: "none", topics: [], confidence: 1, clarify: null, via: "prefilter-miss" };
    const s = sessionId ? store.getSession(sessionId) : undefined;
    const c = await classifyAction(text, { recent: sessionId ? store.turns(sessionId).slice(-7) : [], ideaTitle: s?.idea_id ? ideaTitle(s.idea_id) : null }, d.llm);
    log("intent", JSON.stringify({ text: text.slice(0, 120), ...c }));
    return c;
  }
  const NOT_DONE_HINT = "I haven't added, saved or queued anything. To create skills, say “add <topic> as a skill” (you can name several), then confirm the draft.";
  const capGuard = (reply: string) => { const c = capabilityGuard(reply); if (c.replaced) log("capability guard replaced", JSON.stringify(reply.slice(0, 200))); return c.text; };
  const honestyFacts = (sessionId: string) => {
    const links = store.links(sessionId).filter(l => l.kind !== "attached_idea");
    return "\n\nACTION FACTS (true state; never contradict): no idea, skill, deep dive or note was created in this turn. You cannot add, save, store, queue or remember anything yourself; " +
      "Richard creates skills by saying “add <topic> as a skill” and confirming the draft. " + (links.length ? `Earlier in this conversation these were created: ${links.map(l => l.kind.replace(/_/g, " ")).join(", ")}.` : "Nothing has been created in this conversation.");
  };

  const stateOf = (sessionId: string): Record<string, any> => { const s = store.getSession(sessionId); try { return s?.state ? JSON.parse(s.state) ?? {} : {}; } catch { return {}; } };
  const patchState = (sessionId: string, patch: Record<string, unknown>) => store.setState(sessionId, { ...stateOf(sessionId), ...patch });
  const tutorOf = (sessionId: string): TutorState | null => stateOf(sessionId).tutor ?? null;
  /** Turns tutor mode on/off for a web session. Stack: named by the user, else the idea's linked skills. */
  function setTutor(sessionId: string, on: boolean, stack: string[] = []): TutorState {
    const s = store.getSession(sessionId)!; const prev = tutorOf(sessionId);
    const st = stack.length ? stack : (prev?.stack?.length && !on ? prev.stack : linkedSkills(d.db, s.idea_id).map(k => k.title));
    const t: TutorState = { on, stack: st, since: on ? now() : prev?.since ?? now(), turns: prev?.turns ?? 0 };
    patchState(sessionId, { tutor: t }); return t;
  }
  async function tutorAnswer(sessionId: string, text: string, t: TutorState) {
    const s = store.getSession(sessionId)!;
    const skills = linkedSkills(d.db, s.idea_id); const want = t.stack.map(x => x.toLowerCase());
    const pick = want.length ? skills.filter(k => want.some(w => k.title.toLowerCase().includes(w) || w.includes(k.title.toLowerCase()))) : skills;
    const all = skillFacts(d.db, (pick.length ? pick : skills).map(k => k.id));
    let facts: TutorFact[] = [];
    if (all.length) {
      const [qv] = await d.embed([stripCode(text).slice(0, 1500) || text.slice(0, 1500)]); const fv = await cachedEmbed(all.map(f => f.text), factVecCache);
      facts = all.map((f, i) => ({ ...f, sim: cosine(qv!, fv[i]!) })).filter(f => f.sim >= FACT_MIN_SIM).sort((a, b) => b.sim! - a.sim!).slice(0, 6).map((f, i) => ({ ...f, tag: `F${i + 1}` }));
    }
    const hist = store.turns(sessionId).slice(-9, -1).filter(x => x.role !== "note").map(x => ({ role: x.role as "user" | "assistant", content: stripFooters(x.text).slice(0, 3000) }));
    const raw = await d.llm([{ role: "system", content: tutorSystem(t.stack, facts, s.idea_id ? ideaTitle(s.idea_id) : null) }, ...hist, { role: "user", content: text }],
      { model: TUTOR_MODEL, numCtx: TUTOR_NUM_CTX, numPredict: TUTOR_NUM_PREDICT, temperature: 0.2 });
    const f = finishTutor(raw, facts, NOT_DONE_HINT); if (f.removed.length) log("honesty guard removed", JSON.stringify(f.removed));
    patchState(sessionId, { tutor: { ...t, turns: (t.turns ?? 0) + 1 } });
    return { ...f, facts };
  }

  /** Web chat turn. Keyword actions return a draft for the UI to confirm; nothing is created here. */
  async function webMessage(sessionId: string, text: string): Promise<{ reply: string; action?: { type: "idea_draft"; draft: IdeaDraft } | { type: "skill_draft"; proposal: SkillProposal }; actions?: Array<{ type: "skill_draft"; proposal: SkillProposal }>; used?: string[]; intent?: Classified; guarded?: string[]; timings: Record<string, number> }> {
    const t0 = now(); const timings: Record<string, number> = {};
    const s = store.getSession(sessionId)!;
    const done = (reply: string, extra: object = {}) => { store.addTurn(sessionId, "assistant", reply, "web"); timings.total = now() - t0; return { reply, timings, tutor: tutorOf(sessionId), ...extra }; };
    const fast = timeFastPath(text, new Date(now()));
    if (fast) { store.addTurn(sessionId, "user", text, "web"); return done(fast, { intent: { intent: "time", topics: [], confidence: 1, clarify: null, via: "regex" } }); }
    const toggle = detectTutorToggle(text);
    if (toggle) {
      store.addTurn(sessionId, "user", text, "web");
      const was = tutorOf(sessionId)?.on ?? false; const t = setTutor(sessionId, toggle.on, toggle.stack);
      return done(toggle.on ? `Tutor mode is on${t.stack.length ? ` for ${t.stack.join(" and ")}` : ""}. Paste code for a review, ask how something works, or ask for a short exercise. What are you trying to build right now? Say “exit tutor mode” to stop.`
        : was ? "Tutor mode is off. I'm back to normal chat." : "Tutor mode wasn't on.", { intent: { intent: "tutor_toggle", topics: t.stack.map(n => ({ name: n, note: null })), confidence: 1, clarify: null, via: "regex" } });
    }
    const tutor = tutorOf(sessionId);
    if (!/```/.test(text) && text.length < 400) {
      const tr = tasks.handle("web:" + sessionId, text, "web", { strict: !!tutor?.on });
      if (tr) { store.addTurn(sessionId, "user", text, "web"); return done(tr.reply, { intent: { intent: tr.intent, topics: [], confidence: 1, clarify: null, via: "regex" }, tasks: tr.taskIds ?? [] }); }
      const cr = await calendarTurn(text, calendar, new Date(now()));
      if (cr) { store.addTurn(sessionId, "user", text, "web"); return done(cr.reply, { intent: { intent: "calendar", topics: [], confidence: 1, clarify: null, via: "regex" } }); }
    }
    const codey = /```|\n\s*[}\]);]\s*\n/.test(text) || text.length > 1500; // pasted code is never an action request
    const intent: Intent = codey ? ({ kind: "question", text } as Intent) : parseIntent(text);
    const t9 = now(); const act: Classified = codey ? { intent: "none", topics: [], confidence: 1, clarify: null, via: "regex" } : await detectAction(sessionId, text, intent); timings.intent = now() - t9;
    store.addTurn(sessionId, "user", text, "web");
    if (tutor?.on && act.intent === "none") {
      const t2 = now(); const r = await tutorAnswer(sessionId, text, tutor); timings.llm = now() - t2;
      return done(r.text, { intent: act, used: r.used, guarded: r.removed, mode: "tutor" });
    }
    if (act.intent !== "none" && act.confidence < INTENT_MIN_CONFIDENCE)
      return done(act.clarify ?? (act.intent === "add_skill" ? `Do you want me to draft ${act.topics.length ? act.topics.map(t => t.name).join(" and ") : "this"} as a skill? Say “add ${act.topics[0]?.name ?? "this"} as a skill” to confirm.` : "Do you want me to save this as an idea? Say “make this an idea”."), { intent: act });
    if (act.intent === "status") return done(actionStatus(sessionId, act.topics), { intent: act });
    if (act.intent === "add_skill" && act.topics.length) {
      const props = await topicProposals(sessionId, act.topics);
      patchState(sessionId, { offered: props });
      const lines = props.map(p => p.mode === "idea" ? `• ${p.topic}: deep dive on this idea (${p.ideaTitle})` : `• ${p.topic}: new topic skill${p.relatedIdeaTitle ? `, linked to ${p.relatedIdeaTitle}` : ""}${/Focus:/.test(p.seed) ? " (" + p.seed.match(/Focus: ([^.]+)/)![1] + ")" : ""}`);
      return done(`I've drafted ${props.length === 1 ? "a skill" : props.length + " skills"}. Nothing is queued until you confirm each one:\n${lines.join("\n")}`,
        { action: { type: "skill_draft", proposal: props[0] }, actions: props.map(p => ({ type: "skill_draft", proposal: p })), intent: act });
    }
    if (act.intent === "make_idea") {
      const dft = await draftIdea(sessionId);
      return dft ? done(`Here's a draft idea. Edit it if you like, then confirm.\n\n${dft.title}\n${dft.content}`, { action: { type: "idea_draft", draft: dft } })
        : done("There isn't enough in this conversation yet to turn into an idea.");
    }
    if (act.intent === "add_skill") {
      const p = await proposeSkill(sessionId); if (p) patchState(sessionId, { offered: [p] });
      return p ? done(p.mode === "idea" ? `I can start a deep dive on this idea: ${p.ideaTitle}. Confirm to queue it.` : `I can start a deep dive on the topic "${p.topic}". Confirm to queue it.`, { action: { type: "skill_draft", proposal: p } })
        : done("There isn't enough in this conversation yet to pick a topic.");
    }
    if (s.idea_id) {
      const t1 = now(); const ctx = await loadContext(s.idea_id, text, 6); timings.context = now() - t1;
      const p = buildContext(ctx, text, "web"); const t2 = now();
      const raw = await d.llm([{ role: "system", content: p.system + honestyFacts(sessionId) }, { role: "user", content: p.user }], { numPredict: 450, temperature: 0.3 });
      timings.llm = now() - t2;
      const g = finishGrounded(stripReasoning(raw) || raw, ctx.facts, { cap: false });
      const h = honestyGuard(g.text, false, NOT_DONE_HINT); if (h.removed.length) log("honesty guard removed", JSON.stringify(h.removed));
      return done(capGuard(h.text).slice(0, 2500) || "Sorry, I don't have an answer for that.", { used: g.used, intent: act, guarded: h.removed });
    }
    const hist = store.turns(sessionId).slice(-12, -1).filter(t => t.role !== "note").map(t => ({ role: t.role as "user" | "assistant", content: t.text }));
    const t2 = now();
    const raw = await d.llm([{ role: "system", content: "You are Bailey, Richard's local assistant, in a text chat. Richard's task list is handled by a separate feature (add a task to …, what's on my list, mark … done); never say you can't manage tasks. Answer helpfully in plain text, at most three short paragraphs, no markdown. If you don't know, say so." + honestyFacts(sessionId) }, ...hist, { role: "user", content: text }], { numPredict: 450, temperature: 0.4 });
    timings.llm = now() - t2;
    const h = honestyGuard((stripReasoning(raw) || raw).replace(/[*#`]+/g, "").trim(), false, NOT_DONE_HINT); if (h.removed.length) log("honesty guard removed", JSON.stringify(h.removed));
    return done(capGuard(h.text).slice(0, 2500), { intent: act, guarded: h.removed });
  }
  function closeSession(sessionId: string, reason = "user") { const s = store.getSession(sessionId); if (s && !s.ended_at) { endSession(s, reason); return true; } return false; }

  async function activate(deviceId: string, sess: Session | undefined, ideaId: string): Promise<Session> {
    // A session about another idea, or an idea-less one that already has turns (general Q&A), is closed; the idea gets a fresh session.
    if (sess && (sess.idea_id ? sess.idea_id !== ideaId : store.turns(sess.id).length > 0)) { endSession(sess, "switch"); sess = undefined; }
    if (!sess) sess = store.startSession({ channel: "voice", deviceId, ideaId });
    else { store.setIdea(sess.id, ideaId); store.setState(sess.id, null); }
    return store.getSession(sess.id)!;
  }

  /** [opts.sessionId]: the session the caller already resolved for this device (open, same device). Without it the
   *  device's most recent open voice session is used, as before. */
  async function handle(deviceId: string, text: string, opts: { sessionId?: string } = {}): Promise<Reply> {
    const t0 = now(); const timings: Record<string, number> = {};
    const pref = opts.sessionId ? store.getSession(opts.sessionId) : undefined;
    let sess = pref && !pref.ended_at && pref.channel === "voice" && (!pref.device_id || pref.device_id === deviceId) ? pref : store.activeForDevice(deviceId);
    if (sess && now() - sess.last_activity_at > idleMs) { endSession(sess, "timeout"); sess = undefined; }
    const fast = timeFastPath(text, new Date(now()));
    if (fast) {
      if (sess) { store.addTurn(sess.id, "user", text, "voice"); store.addTurn(sess.id, "assistant", fast, "voice"); }
      timings.total = now() - t0; return { reply: fast, emotion: "neutral", intent: "time", sessionId: sess?.id, ideaId: sess?.idea_id ?? null, timings };
    }
    const prior = sess ? store.turns(sess.id) : [];
    const followUp = calendarFollowUp(text, [...prior].reverse().find(t => t.role === "user")?.text);
    const calRoute = calendarRoute(text, prior.filter(t => t.role === "user").map(t => t.text));
    /** Real calendar answers for [queries] (first one re-fetches the feed when [fresh]); null if none applied. */
    const calendarAnswer = async (queries: string[], fresh: boolean): Promise<string | null> => {
      const tc = now(); const parts: string[] = [];
      for (const cq of queries) { const r = await calendarTurn(cq, calendar, new Date(now()), undefined, { fresh: fresh && !parts.length }); if (r && !parts.includes(r.reply)) parts.push(r.reply); }
      timings.calendar = (timings.calendar ?? 0) + (now() - tc); if (fresh) timings.calendarFresh = 1;
      return parts.length ? parts.join(" ") : null;
    };
    /** A model reply that states what's on a named day is a guess (the model never sees the calendar): swap in the real answer. */
    const checkCalendarClaims = async (reply: string): Promise<string> => {
      if (!calendar) return reply;
      const days = calendarClaimDays(reply); if (!days.length) return reply;
      const real = await calendarAnswer(days, false); if (!real) return reply;
      log("calendar claim replaced", JSON.stringify({ days })); timings.calendarClaim = 1; return real;
    };
    let intent = parseIntent(text);
    const pending: Pending | null = sess?.state ? JSON.parse(sess.state).pending ?? null : null;
    // Navigation turns (open/confirm/recap/close) are not stored: history keeps only the substance of the conversation.
    const NAV = new Set(["open", "confirm", "choose", "recap", "close"]);
    const record = (s: Session | undefined, r: Reply, userText = text): Reply => {
      if (s && !NAV.has(r.intent)) { store.addTurn(s.id, "user", userText, "voice"); store.addTurn(s.id, "assistant", r.reply, "voice"); }
      timings.total = now() - t0; return { ...r, sessionId: s?.id, ideaId: s ? store.getSession(s.id)?.idea_id ?? null : null, timings };
    };
    { // tasks + calendar: deterministic, before the idea/skill flows (a pending idea/skill question wins only for yes/no)
      const tr = pending && (pending.kind === "save_idea" || pending.kind === "save_skill") && /^(yes|yeah|yep|sure|ok|okay|no|nope|nah|cancel)\b/i.test(text.trim()) ? null : tasks.handle("voice:" + deviceId, text, "voice");
      if (tr) return record(sess, { reply: tr.reply, emotion: tr.intent === "task_complete" ? "happy" : "neutral", intent: tr.intent });
      if (calRoute && !(pending && /^(yes|yeah|yep|sure|ok|okay|no|nope|nah|cancel)\b/i.test(text.trim()))) {
        const a = await calendarAnswer(calRoute.queries, calRoute.recheck);
        if (a) return record(sess, { reply: calRoute.recheck ? `I rechecked. ${a}` : a, emotion: "neutral", intent: calRoute.recheck ? "calendar_recheck" : "calendar" });
      }
      const tc = now(); const cr = await calendarTurn(followUp ?? text, calendar, new Date(now()));
      if (cr) { timings.calendar = now() - tc; return record(sess, { reply: cr.reply, emotion: "neutral", intent: cr.intent }); }
    }

    if (intent.kind === "capture") {
      try { const r = await d.captureIdea(intent.content); return record(sess, { reply: `Got it. I saved your idea: ${r.title}.`, emotion: "happy", intent: "capture" }); }
      catch (e) { log("capture failed", e); return record(sess, { reply: "Sorry, I couldn't save that idea.", emotion: "sad", intent: "capture" }); }
    }

    if (pending && sess && (pending.kind === "save_idea" || pending.kind === "save_skill")) {
      if (intent.kind === "yes") {
        store.setState(sess.id, null);
        if (pending.kind === "save_idea") {
          try { const r = await confirmIdea(sess.id, pending.draft); return record(sess, { reply: capReply(`Saved. ${r.title} is in your idea queue.`), emotion: "happy", intent: "make_idea" }); }
          catch (e) { log("make idea failed", e); return record(sess, { reply: "Sorry, I couldn't save that idea.", emotion: "sad", intent: "make_idea" }); }
        }
        const props = pending.proposals?.length ? pending.proposals : [pending.proposal];
        const results = [];
        for (const pr of props) results.push({ pr, r: await confirmSkill(sess.id, pr).catch(e => ({ status: 0, body: { error: String(e) } })) });
        if (results.length === 1) return record(sess, { reply: capReply(skillReply(results[0]!.r, results[0]!.pr)), emotion: results[0]!.r.status === 202 ? "happy" : "neutral", intent: "skill" });
        const ok = results.filter(x => x.r.status === 202).map(x => x.pr.topic), bad = results.filter(x => x.r.status !== 202).map(x => x.pr.topic);
        return record(sess, { reply: capReply((ok.length ? `Okay, I queued deep dives on ${ok.join(" and ")}.` : "") + (bad.length ? ` I couldn't queue ${bad.join(" and ")}; it may already be a skill.` : "")).trim(), emotion: ok.length ? "happy" : "neutral", intent: "skill" });
      }
      if (intent.kind === "no") { store.setState(sess.id, null); return record(sess, { reply: "Okay, I won't save it.", emotion: "neutral", intent: pending.kind === "save_idea" ? "make_idea" : "skill" }); }
      store.setState(sess.id, null); // anything else cancels the question
    } else if (pending && sess && (pending.kind === "confirm" || pending.kind === "choose")) {
      let chosen: { id: string; title: string } | undefined;
      if (intent.kind === "yes" && pending.kind === "confirm") chosen = pending.candidates[0];
      else if (intent.kind === "pick") chosen = pending.candidates[intent.index];
      else if (intent.kind === "yes" && pending.kind === "choose") return record(sess, { reply: `Which one: ${pending.candidates.map(c => c.title).join(", or ")}?`, emotion: "neutral", intent: "choose" });
      else if (intent.kind === "no") {
        const rest = pending.kind === "confirm" ? pending.candidates.slice(1) : [];
        if (rest.length) { store.setState(sess.id, { pending: { kind: "confirm", candidates: rest } }); return record(sess, { reply: capReply(`Or did you mean ${rest[0]!.title}?`), emotion: "neutral", intent: "confirm" }); }
        store.setState(sess.id, null); return record(sess, { reply: "Okay. Which idea do you want to talk about?", emotion: "neutral", intent: "confirm" });
      }
      if (chosen) {
        const s2 = await activate(deviceId, sess, chosen.id); const t1 = now();
        const r = await recap(chosen.id); timings.recap = now() - t1;
        return record(s2, { reply: r, emotion: "happy", intent: "recap" });
      }
      store.setState(sess.id, null); // anything else cancels the pending question and is handled normally
    }

    let opened: Awaited<ReturnType<typeof match>> | null = null;
    if (intent.kind === "open") {
      const t1 = now(); const m = opened = await match(intent.query); timings.match = now() - t1;
      log("match", JSON.stringify({ q: intent.query, kind: m.kind, top: m.ranked.slice(0, 3).map(r => [r.title, r.score]) }));
      if (m.kind === "none" && intent.strong) return record(sess, { reply: "I couldn't find an idea like that. Try saying part of its title.", emotion: "neutral", intent: "open" });
      if (m.kind === "none") intent = { kind: "question", text: clean(text) }; // bare "open X" with no match: a question
    }
    if (intent.kind === "open") {
      const m = opened!;
      const pend: Pending = m.kind === "confident" ? { kind: "confirm", candidates: m.top } : { kind: "choose", candidates: m.top };
      if (!sess) sess = store.startSession({ channel: "voice", deviceId, state: { pending: pend } }); else store.setState(sess.id, { pending: pend });
      const reply = m.kind === "confident" ? capReply(`${m.top[0]!.title}?`) : m.top.length > 1 ? capReply(`Did you mean ${m.top[0]!.title}, or ${m.top[1]!.title}?`) : capReply(`Did you mean ${m.top[0]!.title}?`);
      if (m.kind === "ambiguous" && m.top.length === 1) store.setState(sess.id, { pending: { kind: "confirm", candidates: m.top } });
      return record(sess, { reply, emotion: "neutral", intent: "open" });
    }

    const active = sess?.idea_id ? sess : undefined;
    if (intent.kind === "close") {
      if (!sess) return { reply: "Okay.", emotion: "neutral", intent: "close", timings };
      const title = sess.idea_id ? ideaTitle(sess.idea_id) : null;
      const r = record(sess, { reply: title ? capReply(`Okay, closing ${title}. I'll remember where we left off.`) : "Okay.", emotion: "neutral", intent: "close" });
      endSession(store.getSession(sess.id)!, "user"); return r;
    }
    if (intent.kind === "question" && prefilter(text)) {
      const act = await detectAction(sess?.id ?? null, text, intent);
      if (act.intent !== "none" && act.confidence < INTENT_MIN_CONFIDENCE) return record(sess, { reply: capReply(act.clarify ?? "Do you want me to save that? Say: add it as a skill, or: make this an idea."), emotion: "neutral", intent: "clarify" });
      if (act.intent === "status") return record(sess, { reply: capReply(sess ? actionStatus(sess.id, act.topics).replace(/\n/g, " ") : "I haven't added anything yet."), emotion: "neutral", intent: "status" });
      if (act.intent === "make_idea") intent = { kind: "make_idea" };
      else if (act.intent === "add_skill" && !act.topics.length) intent = { kind: "skill" };
      else if (act.intent === "add_skill") {
        if (!sess) sess = store.startSession({ channel: "voice", deviceId });
        store.addTurn(sess.id, "user", text, "voice");
        const props = await topicProposals(sess.id, act.topics);
        store.setState(sess.id, { pending: { kind: "save_skill", proposal: props[0]!, proposals: props }, offered: props });
        const reply = capReply(`Start ${props.length === 1 ? "a deep dive" : "deep dives"} on ${props.map(p => p.topic).join(" and ")}?`); store.addTurn(sess.id, "assistant", reply, "voice");
        timings.total = now() - t0; return { reply, emotion: "neutral", intent: "skill", sessionId: sess.id, ideaId: sess.idea_id, timings };
      }
    }
    if (intent.kind === "make_idea" || intent.kind === "skill") {
      if (!sess) return { reply: "There's nothing to save yet. Tell me about it first.", emotion: "neutral", intent: intent.kind, timings };
      store.addTurn(sess.id, "user", text, "voice");
      if (intent.kind === "make_idea") {
        const dft = await draftIdea(sess.id);
        if (!dft) { const reply = "There isn't enough in our conversation yet to make an idea."; store.addTurn(sess.id, "assistant", reply, "voice"); return { reply, emotion: "neutral", intent: "make_idea", sessionId: sess.id, timings }; }
        store.setState(sess.id, { pending: { kind: "save_idea", draft: dft } });
        const reply = capReply(`The idea is: ${dft.title}. Save it?`); store.addTurn(sess.id, "assistant", reply, "voice");
        timings.total = now() - t0; return { reply, emotion: "neutral", intent: "make_idea", sessionId: sess.id, ideaId: sess.idea_id, timings };
      }
      const p = await proposeSkill(sess.id);
      if (!p) { const reply = "There isn't enough in our conversation yet to pick a topic."; store.addTurn(sess.id, "assistant", reply, "voice"); return { reply, emotion: "neutral", intent: "skill", sessionId: sess.id, timings }; }
      store.setState(sess.id, { pending: { kind: "save_skill", proposal: p } });
      const reply = capReply(p.mode === "idea" ? `Start a deep dive on ${p.ideaTitle}?` : `Start a deep dive on the topic ${p.topic}?`); store.addTurn(sess.id, "assistant", reply, "voice");
      timings.total = now() - t0; return { reply, emotion: "neutral", intent: "skill", sessionId: sess.id, ideaId: sess.idea_id, timings };
    }
    if (!active) {
      if (intent.kind === "note" || intent.kind === "evaluation")
        return { reply: "Open an idea first. For example, say: let's talk about the habit tracker.", emotion: "neutral", intent: intent.kind, timings };
      const t1 = now(); const answered = capReply(capGuard(honestyGuard(await d.generalAnswer(text, voiceHistory(prior)), false, "I haven't saved anything. Say: add it as a skill, to create one.").text)); timings.llm = now() - t1;
      const reply = await checkCalendarClaims(answered);
      // General questions are kept in an idea-less voice session so "make this an idea" can use them.
      if (!sess) sess = store.startSession({ channel: "voice", deviceId });
      return record(sess, { reply, emotion: "neutral", intent: reply === answered ? "general" : "calendar_checked" });
    }
    const ideaId = active.idea_id!;
    if (intent.kind === "note") {
      store.addTurn(active.id, "note", intent.text, "voice");
      timings.total = now() - t0; return { reply: "Noted.", emotion: "happy", intent: "note", sessionId: active.id, ideaId, timings };
    }
    if (intent.kind === "evaluation") {
      const e = d.db.prepare(`SELECT feasibility, cost, relevance, novelty, summary FROM idea_evaluations WHERE idea_id = ?`).get(ideaId) as IdeaContext["evaluation"];
      const reply = e ? capReply(`Feasibility ${e.feasibility}, cost ${e.cost}, relevance ${e.relevance}, novelty ${e.novelty}, out of five. ${(e.summary.match(/[^.!?]+[.!?]/) ?? [""])[0]}`)
        : "It hasn't been evaluated yet.";
      return record(active, { reply, emotion: "neutral", intent: "evaluation" });
    }
    if (intent.kind === "yes" || intent.kind === "no" || intent.kind === "pick") return record(active, { reply: "Okay.", emotion: "neutral", intent: intent.kind });
    // grounded question
    const q = intent.kind === "question" ? intent.text : text;
    const t1 = now(); const ctx0 = await loadContext(ideaId, q); timings.context = now() - t1;
    // This session's turns go in as chat history; the context keeps only earlier sessions' turns (no duplicates).
    const ctx = { ...ctx0, recent: ctx0.recent.filter(t => t.session_id !== active.id) };
    const p = buildContext(ctx, q); const t2 = now();
    const raw = await d.llm([{ role: "system", content: p.system + (sess ? honestyFacts(active.id) : "") }, ...voiceHistory(store.turns(active.id)), { role: "user", content: p.user }], { numPredict: 150, temperature: 0.3 });
    timings.llm = now() - t2;
    const g0 = finishGrounded(raw, ctx.facts);
    const g = { ...g0, text: capReply(capGuard(honestyGuard(g0.text, false, "I haven't saved anything. Say: add it as a skill, to create one.").text)) };
    log("grounded", JSON.stringify({ facts: ctx.facts.map(f => [f.tag, f.source, f.sim.toFixed(3)]), used: g.used }));
    const greply = g.text ? await checkCalendarClaims(g.text) : "Sorry, I don't have a short answer for that.";
    return record(active, { reply: greply, emotion: "neutral", intent: greply === g.text || !g.text ? "grounded" : "calendar_checked" });
  }

  return { tasks, taskStore, calendar, setTutor, tutorOf, handle, sweepIdle, summarize, recap, match, loadContext, store, draftIdea, proposeSkill, confirmIdea, confirmSkill, webMessage, closeSession, flush: () => Promise.all([...pendingSummaries]) };
}
export type Explorer = ReturnType<typeof createExplorer>;
