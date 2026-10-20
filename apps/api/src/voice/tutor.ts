// Coding tutor mode for web chat (per-session flag in conversation_sessions.state; no schema change).
// Stack-agnostic: the language/framework comes from the user's words or from skills linked to the session's idea.
import type Database from "better-sqlite3";
import { stripReasoning } from "./filters.js";
import { honestyGuard } from "./intent.js";

export const TUTOR_MODEL = process.env.TUTOR_MODEL ?? process.env.CHAT_MODEL ?? process.env.VOICE_MODEL ?? "gemma4:e4b-it-qat";
export const TUTOR_NUM_CTX = Number(process.env.TUTOR_NUM_CTX ?? 8192);   // code needs more context; 8k keeps a 4B model well inside 16 GB
export const TUTOR_NUM_PREDICT = Number(process.env.TUTOR_NUM_PREDICT ?? 1200);
export const MAX_MESSAGE_CHARS = 20000;  // long code pastes
export const MAX_TUTOR_REPLY_CHARS = 8000;

export type TutorState = { on: boolean; stack: string[]; since: number; turns?: number };
export type TutorFact = { tag: string; text: string; skill: string; url: string | null; sim?: number };

/** "tutor me on Dart", "tutor mode on", "exit tutor mode", "stop tutoring". Returns null when the text is not a toggle. */
export function detectTutorToggle(text: string): { on: boolean; stack: string[] } | null {
  const t = text.trim();
  if (t.length > 200) return null; // a long paste is never a toggle
  if (/\b(exit|leave|stop|end|quit|turn off|switch off|disable|close)\s+(the\s+)?(tutor(ing)?|tutor mode)\b|\btutor(ing)? mode off\b|\bno more tutoring\b|\bstop tutoring\b/i.test(t)) return { on: false, stack: [] };
  const m = t.match(/\b(?:tutor me|be my (?:coding )?tutor|(?:enter|start|turn on|switch on|enable|use)\s+(?:the\s+)?tutor(?:ing)?(?: mode)?|tutor mode(?: on)?|teach me)\b(?:\s+(?:on|in|with|for|about))?\s*([^.?!\n]*)/i);
  if (!m) return null;
  const stack = (m[1] ?? "").split(/\s*(?:,|\band\b|&|\/)\s*/i).map(s => s.replace(/\b(please|now|mode|while i code|as i code|development|programming)\b/gi, "").trim()).filter(s => /^[\w.+#-]{1,30}( [\w.+#-]{1,30}){0,2}$/.test(s)).slice(0, 4);
  return { on: true, stack };
}

/** Skills that describe the session's stack: the idea's own skill + linked topic skills. */
export function linkedSkills(db: Database.Database, ideaId: string | null): Array<{ id: string; title: string }> {
  if (!ideaId) return [];
  return db.prepare(`SELECT s.id, s.title FROM skills s WHERE s.status = 'ready' AND s.id IN (SELECT skill_id FROM skill_idea_links WHERE idea_id = ?) ORDER BY s.title`).all(ideaId) as Array<{ id: string; title: string }>;
}

/** Verified findings of the given skills with their source URL. */
export function skillFacts(db: Database.Database, skillIds: string[]) {
  if (!skillIds.length) return [] as Array<{ text: string; skill: string; url: string | null }>;
  return db.prepare(`SELECT f.claim AS text, s.title AS skill, COALESCE(r.final_url, r.url) AS url FROM skill_findings f JOIN skills s ON s.id = f.skill_id AND f.version = s.version
    LEFT JOIN research_chunks c ON c.id = f.chunk_id LEFT JOIN research_sources r ON r.id = c.source_id WHERE f.verified = 1 AND s.id IN (${skillIds.map(() => "?").join(",")})`).all(...skillIds) as Array<{ text: string; skill: string; url: string | null }>;
}

export function tutorSystem(stack: string[], facts: TutorFact[], ideaTitle: string | null): string {
  return [
    `You are Bailey, Richard's patient coding tutor in a text chat${stack.length ? `, focused on ${stack.join(" and ")}` : ""}${ideaTitle ? ` while he builds "${ideaTitle}"` : ""}.`,
    "How to tutor:",
    "- Explain concepts step by step, in short numbered steps, with a tiny code example when it helps.",
    "- If it is unclear what he is trying to build, ask one short question about it.",
    "- When he pastes code, review it: first list concrete bugs (with the line or expression), then null-safety and async/await issues, then idioms and style. Show a corrected snippet. Do not invent problems; if the code looks correct, say so.",
    "- End with one suggested next small step.",
    "- Give a short exercise only when he asks for one; do not give the answer unless he asks.",
    "- Put all code in fenced Markdown code blocks with a language tag, e.g. ```dart. Keep indentation. Prose stays plain (no headings).",
    facts.length ? "SKILL FACTS (verified, from his skill write-ups). When a sentence relies on one, cite it like [F2]. Only cite a fact that says what you claim." : "There are no skill facts for this question.",
    ...facts.map(f => `[${f.tag}] (${f.skill}) ${f.text}`),
    "When you explain something that is not in the SKILL FACTS, that is fine, but do not cite it; it will be marked as general knowledge.",
    "You cannot create, save, queue or store anything; never say you did."
  ].join("\n");
}

/** Splits text into code fences and prose so prose-only filters never touch code. */
export function splitFences(text: string): Array<{ code: boolean; text: string }> {
  const parts: Array<{ code: boolean; text: string }> = []; const re = /```[^\n`]*\n[\s\S]*?(?:```|$)/g; let last = 0;
  for (const m of text.matchAll(re)) { if (m.index! > last) parts.push({ code: false, text: text.slice(last, m.index) }); parts.push({ code: true, text: m[0] }); last = m.index! + m[0].length; }
  if (last < text.length) parts.push({ code: false, text: text.slice(last) });
  return parts;
}
/** Replaces code with a short marker (voice recaps / summaries never read code aloud). */
export function stripCode(text: string): string {
  return splitFences(text).map(p => p.code ? " [code snippet] " : p.text).join("").replace(/\s*\[code snippet\]\s*/g, " [code snippet] ").replace(/[ \t]+/g, " ").trim();
}

/** Post-processing: strip leaked reasoning, keep only valid citations, honesty guard on prose only, label general knowledge, add sources. */
/** Removes our own source/general-knowledge footers (from history, or echoed by the model). */
export const stripFooters = (t: string) => t.replace(/\n*\(General knowledge: this answer goes beyond[^)]*\)\s*/g, "\n").replace(/\n*From your skills: [^\n]*/g, "").trim();
export function finishTutor(raw: string, facts: TutorFact[], notDoneHint: string) {
  let text = stripFooters(stripReasoning(raw) || raw);
  // qwen3 sometimes reasons in plain text before answering: drop leading thinking-aloud paragraphs.
  const paras = text.split(/\n{2,}/); let k = 0;
  while (k < paras.length - 1 && !/```/.test(paras[k]!) && /^\s*(okay|ok|alright|hmm|wait|so,|let me|let's see|first,? i|i need to|looking at|the user|but wait|now,? (?:i|let))/i.test(paras[k]!)) k++;
  text = paras.slice(k).join("\n\n");
  const used: string[] = []; const removed: string[] = [];
  const parts = splitFences(text).map(p => {
    if (p.code) return p.text.endsWith("```") ? p.text : p.text + "\n```"; // close an unterminated fence
    let s = p.text.replace(/\[((?:F\d+(?:,\s*)?)+)\]/g, (_m, tags: string) => {
      const ok = tags.split(/,\s*/).filter(t => facts.some(f => f.tag === t));
      ok.forEach(t => { if (!used.includes(t)) used.push(t); });
      return ok.length ? `[${ok.join(", ")}]` : "";
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/^#{1,6}\s+/gm, ""); // plain prose: no bold/headings (code untouched)
    const h = honestyGuard(s, false, ""); removed.push(...h.removed); s = h.removed.length ? h.text : s;
    return s;
  });
  text = parts.join("").replace(/\n{3,}/g, "\n\n").trim();
  if (removed.length) text += `\n\n${notDoneHint}`;
  const cited = facts.filter(f => used.includes(f.tag));
  text += cited.length
    ? `\n\nFrom your skills: ${cited.map(f => `[${f.tag}] ${f.skill}${f.url ? ` (${f.url})` : ""}`).join("; ")}. Anything without a [F#] tag is general knowledge, beyond your skill write-ups.`
    : `\n\n(General knowledge: this answer goes beyond your skill write-ups; nothing in them was cited.)`;
  return { text: text.slice(0, MAX_TUTOR_REPLY_CHARS), used, removed };
}
