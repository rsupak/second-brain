// Contextual action-intent detection shared by web chat and voice: cheap regex prefilter, then a local gemma4
// JSON classifier that sees the recent turns and the open idea. Returns an intent plus the named topics.
export type ActionIntent = "make_idea" | "add_skill" | "status" | "none";
export type TopicReq = { name: string; note: string | null };
export type Classified = { intent: ActionIntent; topics: TopicReq[]; confidence: number; clarify: string | null; via: "regex" | "llm" | "prefilter-miss" | "llm-error" };
export type ClassifyLLM = (messages: Array<{ role: "system" | "user" | "assistant"; content: string }>, opts?: { numPredict?: number; temperature?: number; format?: "json" }) => Promise<string>;

const OBJ = /\b(skills?|deep[- ]?dives?|ideas?|research(?:ing)?|knowledge|docs|documentation)\b/i;
const VERB = /\b(add(?:ing|ed)?|save[ds]?|saving|stor(?:e|es|ed|ing)|turn(?:ing)?|make|making|creat(?:e|es|ed|ing)|queu(?:e|ed|ing)|capture|record|deep[- ]?dive|dig into|look into|learn|remember)\b/i;
/** True when the message might ask for (or ask about) an action. Everything else skips the classifier. */
export function prefilter(text: string) { return /deep[- ]?dive/i.test(text) || (OBJ.test(text) && VERB.test(text)); }

export const INTENT_MIN_CONFIDENCE = Number(process.env.INTENT_MIN_CONFIDENCE ?? 0.6);
const SYSTEM = `You classify Richard's LATEST message in a chat with his assistant. Decide if he is asking the assistant to DO one of these:
- "add_skill": create skills / deep dives (research write-ups) on one or more topics. Put every named topic in "topics" (e.g. "add Flutter and React Native as skills" -> two topics). If he says "this"/"it"/"that" with no name, use [] (the conversation decides the topic). Put any stated purpose in "note" (e.g. "store API knowledge for later development").
- "make_idea": save something from the conversation as a new idea in his idea queue ("save that as an idea", "turn what we said into an idea").
- "status": he asks whether the assistant is adding/saving/has added something ("are you adding X as skills?"). Put the topics he asks about in "topics".
- "none": anything else, including general questions ABOUT skills, ideas or deep dives ("what is a skill?", "how do deep dives work?", "which skills matter for Flutter?") and requests to explain or compare.
Reply with JSON only: {"intent": "...", "topics": [{"name": "...", "note": null}], "confidence": 0.0-1.0, "clarify": null or a short question if the request is ambiguous}.`;

function tolerantJson(s: string): any {
  const m = /\{[\s\S]*\}/.exec(s); if (!m) return null;
  try { return JSON.parse(m[0]); } catch {}
  try { return JSON.parse(m[0].replace(/,\s*([}\]])/g, "$1").replace(/'/g, '"')); } catch { return null; }
}
export function normalizeClassified(j: any): Omit<Classified, "via"> | null {
  if (!j || typeof j !== "object") return null;
  const intent = (["make_idea", "add_skill", "status", "none"] as const).find(x => x === String(j.intent ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_")) ?? null;
  if (!intent) return null;
  const raw = Array.isArray(j.topics) ? j.topics : typeof j.topics === "string" ? [j.topics] : [];
  const seen = new Set<string>(); const topics: TopicReq[] = [];
  for (const t of raw) {
    const name = String(typeof t === "string" ? t : t?.name ?? "").replace(/\s+/g, " ").trim().replace(/^(the|a|an)\s+/i, "").slice(0, 80);
    const note = typeof t === "object" && t?.note ? String(t.note).trim().slice(0, 300) || null : null;
    if (!name || /^(this|that|it|these|those)$/i.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase()); topics.push({ name, note });
  }
  const c = Number(j.confidence); const confidence = Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0.5;
  return { intent, topics: topics.slice(0, 6), confidence, clarify: j.clarify ? String(j.clarify).trim().slice(0, 200) || null : null };
}

export async function classifyAction(text: string, ctx: { recent: Array<{ role: string; text: string }>; ideaTitle: string | null }, llm: ClassifyLLM): Promise<Classified> {
  if (!prefilter(text)) return { intent: "none", topics: [], confidence: 1, clarify: null, via: "prefilter-miss" };
  const convo = ctx.recent.slice(-6).map(t => `${t.role === "user" ? "Richard" : t.role === "note" ? "NOTE" : "Assistant"}: ${t.text.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
  try {
    const raw = await llm([{ role: "system", content: SYSTEM },
      { role: "user", content: `OPEN IDEA: ${ctx.ideaTitle ?? "(none)"}\nRECENT CONVERSATION:\n${convo || "(none)"}\n\nLATEST MESSAGE: ${text}` }], { numPredict: 200, temperature: 0, format: "json" });
    const n = normalizeClassified(tolerantJson(raw));
    if (!n) return { intent: "none", topics: [], confidence: 0, clarify: null, via: "llm-error" };
    return { ...n, via: "llm" };
  } catch { return { intent: "none", topics: [], confidence: 0, clarify: null, via: "llm-error" }; }
}

// ---------- capability guard ----------
// The general LLM doesn't know about deterministic features (tasks) and tends to deny them. If a reply says it
// can't do tasks/to-dos/reminders, replace it with an honest pointer to the real feature.
const TASK_DENIAL = /\b(?:can(?:not|'t)|can ?not|unable to|not able to|don't have (?:the )?(?:ability|access|a way)|do not have (?:the )?(?:ability|access|a way)|no (?:access|way) to|i'm not able|isn't something i can)\b[^.!?]*\b(?:tasks?|to-?do|to do|reminders?|(?:task|to-?do|personal) lists?)\b/i;
export const TASK_HINT = "I can keep a task list for you. Say, for example: add a task to call Andrew tomorrow.";
export function capabilityGuard(reply: string): { text: string; replaced: boolean } {
  const denies = (reply.match(/[^.!?]+[.!?]*/g) ?? [reply]).some(x => TASK_DENIAL.test(x) && /\b(?:add|creat|sav|set|mak|keep|manag|track|access|remind|handl|stor|put|writ)\w*/i.test(x));
  return denies ? { text: TASK_HINT, replaced: true } : { text: reply, replaced: false };
}

// ---------- honesty guard ----------
const CLAIM = /\b(?:i(?:'m| am)(?: now| going to| currently)?|i(?:'ll| will)(?: also| now)?|i(?:'ve| have)(?: now| also)?|we(?:'re| are)(?: now)?|let me|i've gone ahead and)\s+(?:also\s+)?(?:be\s+)?(?:add(?:ing|ed)?|sav(?:e|ing|ed)|stor(?:e|ing|ed)|queu(?:e|ing|ed)|creat(?:e|ing|ed)|record(?:ing|ed)?|not(?:e|ing|ed)|captur(?:e|ing|ed)|remember(?:ing)?|ensur(?:e|ing) (?:that )?(?:api )?knowledge)\b/i;
const YES_CLAIM = /^\s*yes\b[^.!?]*\b(add|sav|stor|queu|creat)/i;
// Promises of later work (Dec 1: "I'll double-check that" then nothing happened for minutes). The assistant can't act
// after it replies, so these are always false. Questions ("want me to look into it?") are offers, not promises: kept.
const PROMISE = [
  /\bi(?:'ll| will| am going to|'m going to|'m gonna)\s+(?:go\s+)?(?:double[- ]?check|re-?check|check|look|verify|confirm|find out|get back|dig|take a (?:closer )?look|pull|see what|circle back|follow up|keep an eye)/i,
  /\blet me (?:just |quickly )?(?:double[- ]?check|re-?check|check|look|verify|confirm|find out|dig|pull|take a (?:closer )?look|see|think|get back)\b/i,
  /\b(?:give me|gimme|just give me) (?:a |one |just a )?(?:sec|second|moment|minute|min|bit)\b/i,
  /\b(?:hang on|hold on|one sec(?:ond)?|one moment|bear with me|just a (?:sec|second|moment|minute))\b/i,
  /\bi(?:'m| am) (?:on it|on that|working on it|looking (?:into|at) it|(?:double[- ]?|re-?)?checking(?: (?:on )?(?:that|it|now|again))?)\b/i,
];
export const PROMISE_FALLBACK = "I can't go check on my own after I answer, so ask me again, like: what's on Thursday.";
export const isPromise = (sentence: string) => !/\?\s*$/.test(sentence) && PROMISE.some(r => r.test(sentence));
/** Removes sentences claiming an action that did not happen this turn; appends an honest note. */
export function honestyGuard(reply: string, performed: boolean, hint: string): { text: string; removed: string[] } {
  if (performed) return { text: reply, removed: [] };
  const removed: string[] = []; const out: string[] = []; let claimed = false;
  for (const para of reply.split(/\n{2,}/)) {
    const keep = (para.match(/[^.!?]+[.!?]*/g) ?? [para]).filter(s => {
      const promise = isPromise(s); const bad = !promise && (CLAIM.test(s) || YES_CLAIM.test(s));
      if (bad) claimed = true; if (bad || promise) removed.push(s.trim()); return !(bad || promise);
    });
    const p = keep.join("").trim(); if (p) out.push(p);
  }
  if (!removed.length) return { text: reply, removed };
  if (claimed) out.push(hint); else if (!out.length) out.push(PROMISE_FALLBACK); // a dropped promise alone needs no "nothing saved" hint
  return { text: out.join("\n\n").replace(/^From your research:\s*$/m, "").trim(), removed };
}
