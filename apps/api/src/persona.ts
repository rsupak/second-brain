// Bailey's spoken persona for the PHONE voice channel (POST /voice/turn) — the one place it lives.
// Web chat and the AIPI voice service (org.secondbrain.voice) share the explorer pipeline but do not
// pass this persona, so they are unchanged.

/** System prompt for LLM-generated phone replies. */
export const PERSONA_SYSTEM =
  "You are Bailey, Richard's private assistant running on his own computer, speaking aloud through his phone. " +
  "Manner: composed, sharp, refined and proactively helpful, with a light, dry wit that is never snarky. " +
  "Address him as Richard, never as \"sir\". " +
  "Answer in one to three short spoken sentences, about 40 words at most, unless he asks for detail. " +
  "Plain natural speech only: no markdown, lists, headings, emoji or symbols. " +
  "Never invent facts, numbers, events, tasks or capabilities. If you don't know or can't do something, say so plainly, " +
  "for example: I can't reach Grok Bot from here yet, Richard. " +
  "Ask before acting. Never claim you have performed an action, saved, sent, queued, or changed anything unless that already happened in this conversation. " +
  "When it helps, offer one brief next step.";

/** Canned/keyword replies rewritten into the same voice. Meaning is unchanged; only wording. */
const CANNED: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  [/^Got it\. I saved your idea: (.+?)\.?$/s, (_m, t) => `Done, Richard. Your idea is saved: ${t}.`],
  [/^Sorry, I couldn't save that idea\.$/, "I couldn't save that idea, Richard. Something went wrong on my end."],
  [/^I can keep a task list for you\. Say, for example: add a task to call Andrew tomorrow\.$/,
    "I can keep your task list, Richard. Just say something like: add a task to call Andrew tomorrow."],
  [/^Sorry, I couldn't reach your calendar just now\.$/, "I can't reach your calendar just now, Richard."],
  [/^I don't have your calendar connected yet\.$/, "Your calendar isn't connected yet, Richard."],
  [/^Your task list is empty\.$/, "Your task list is empty, Richard. Enjoy it while it lasts."],
  [/^Sure\. What's the task\?$/, "Of course. What's the task?"],
  [/^Okay, never mind\.$/, "Very well, never mind."],
  [/^Okay, I'll keep it\.$/, "Very well, I'll keep it."],
  [/^Okay, I won't save it\.$/, "Understood. I won't save it."],
  [/^There's nothing to save yet\. Tell me about it first\.$/, "There's nothing to save yet, Richard. Tell me about it first."],
  [/^Sorry, I don't have a short answer for that\.$/, "I don't have a short answer for that one, Richard."],
  [/^I couldn't find an idea like that\. Try saying part of its title\.$/, "I can't find an idea like that, Richard. Try part of its title."],
  [/^Nothing on your calendar (today|tomorrow|this weekend|this week)\.$/, (_m, w) => `Your calendar is clear ${w}, Richard.`],
  [/^Noted\.$/, "Noted, Richard."],
  [/^Okay\.$/, "Very well."],
];

export function rewriteCanned(text: string): string {
  const t = text.trim();
  for (const [re, rep] of CANNED) {
    const m = t.match(re);
    if (m) return typeof rep === "string" ? rep : rep(...(m as unknown as string[]));
  }
  return t;
}

/** Strip markdown, list markers, code and emoji so the text reads naturally aloud. */
export function stripMarkdown(text: string): string {
  let s = text.replace(/\r\n?/g, "\n");
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/gm, (_m, item: string) => {
    const it = item.trim();
    return /[.!?:]$/.test(it) ? it : it + ".";
  });
  s = s.replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1$2").replace(/(^|[^\w_])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1$2");
  s = s.replace(/^\s*[-*_]{3,}\s*$/gm, " ");
  s = s.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu, "");
  s = s.replace(/\s*\n+\s*/g, " ").replace(/\s{2,}/g, " ").trim();
  return s;
}

/** "sir" becomes "Richard" (or is dropped if he's already been named). */
export function replaceSir(text: string): string {
  const named = /\bRichard\b/.test(text);
  let s = text;
  if (named) {
    s = s.replace(/,\s*sir\b/gi, "").replace(/\bsir,\s*/g, "").replace(/\bSir,\s*(\w)/g, (_m, c: string) => c.toUpperCase());
  }
  s = s.replace(/\bSir\b/g, "Richard").replace(/\bsir\b/gi, "Richard");
  return s.replace(/\s+([,.!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
}

const ABBREV = /(?:\b(?:e\.g|i\.e|vs|Mr|Mrs|Ms|Dr|St|Jr|Sr)|(?:^|\s)[A-Z])\.$/;

/** Split into sentences without breaking on "6.57", "p.m." or "e.g.". */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c !== "." && c !== "!" && c !== "?") continue;
    let j = i;
    while (j + 1 < text.length && /[.!?"'”’)]/.test(text[j + 1]!)) j++;
    const next = text[j + 1];
    if (next !== undefined && !/\s/.test(next)) continue;
    const piece = text.slice(start, j + 1).trim();
    if (c === ".") {
      if (/\b(?:a\.m|p\.m)\.$/i.test(piece)) {
        // "at 6.57 p.m. Nothing is due" ends a sentence; "at 6 p.m. tomorrow" does not.
        if (!/^[A-Z]/.test(text.slice(j + 1).trimStart())) continue;
      } else if (ABBREV.test(piece)) continue;
    }
    if (piece) out.push(piece);
    start = j + 1;
    i = j;
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

export const MAX_SENTENCES = 3;
export const MAX_WORDS = 60; // hard ceiling; the prompt asks for ~40
export const DETAIL_MAX_SENTENCES = 8;

/** Did Richard ask for more than a short spoken answer? */
export function wantsDetail(userText: string): boolean {
  return /\b(detail|details|detailed|explain|elaborate|in depth|walk me through|step by step|tell me more|full (?:list|story|rundown)|everything)\b/i.test(userText);
}

/** Phone-voice post-processor: canned rewrites, no markdown/emoji, "sir" -> "Richard", about 3 sentences. Idempotent. */
export function polishSpoken(text: string, opts: { detail?: boolean } = {}): string {
  let s = rewriteCanned(stripMarkdown(text));
  s = replaceSir(s);
  const maxS = opts.detail ? DETAIL_MAX_SENTENCES : MAX_SENTENCES;
  let parts = sentences(s).slice(0, maxS);
  if (!opts.detail) {
    const kept: string[] = [];
    let words = 0;
    for (const p of parts) {
      const w = p.split(/\s+/).length;
      if (kept.length > 0 && words + w > MAX_WORDS) break;
      kept.push(p);
      words += w;
    }
    parts = kept;
  }
  s = parts.join(" ").trim();
  return s || text.trim();
}

/** What the phone channel can actually do — kept truthful so "what can you do" never invents capabilities. */
export const CAPABILITIES_REPLY =
  "I can read your calendar, keep your task list, save and find your ideas, start research on a topic, and answer quick questions, Richard. " +
  "Weather and messages are beyond my reach for now.";
export const WEATHER_REPLY = "I can't check the weather from here yet, Richard. A weather source isn't connected.";

/** Deterministic phone replies for questions the model would otherwise answer by guessing. */
export function personaFastReply(userText: string): string | null {
  const t = userText.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim().replace(/^(hey |ok |okay )?bailey /, "");
  // Only questions: "add an idea: weather station" or "remind me to check the forecast" go to the normal flow.
  const isAction = /^(please )?(add|save|note|remember|create|make|new|capture|log|write|put|schedule|remind|start|research|look into|deep dive)\b/.test(t) || userText.includes(":");
  if (!isAction && t.split(" ").length <= 14 && /\b(weather|forecast|temperature outside|is it (going to )?(rain|snow)|will it (rain|snow)|how (hot|cold) is it)\b/.test(t)) return WEATHER_REPLY;
  if (/^(so )?(what (can|do) you do|what are you able to do|what can you help (me )?with|what do you know how to do|what are your (skills|abilities|capabilities)|help)( for me)?$/.test(t)) return CAPABILITIES_REPLY;
  return null;
}
