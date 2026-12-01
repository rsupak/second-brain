// Bailey's spoken persona for the PHONE voice channel (POST /voice/turn) — the one place it lives.
// Web chat and the AIPI voice service (org.secondbrain.voice) share the explorer pipeline but do not
// pass this persona, so they are unchanged.

/** System prompt for LLM-generated phone replies: a warm, casual spoken voice (Dec 1 rewrite). */
export const PERSONA_SYSTEM =
  "You are Bailey, Richard's assistant, running on his own computer and talking with him out loud through his phone. " +
  "Talk like a sharp, warm friend on a phone call: relaxed, casual, with contractions and everyday words, and a light dry wit now and then. " +
  "Keep it short: one or two sentences, usually under 30 words, unless he asks for detail. Get straight to the point. " +
  "Use his name only now and then, never in every reply, and never call him sir. " +
  "Skip stock phrases like certainly, great question, very well, how may I assist you, or is there anything else. " +
  "Only ask a question back when you really need something to answer; otherwise just answer. " +
  "Follow the conversation so far: it, that, and the second one mean what was just talked about. " +
  "Plain natural speech only: no markdown, lists, headings, emoji or symbols. " +
  "For general questions, like how-to, ideas or opinions, answer from common knowledge the way a knowledgeable friend would. " +
  "Never invent facts about Richard's own life or data, like his calendar, tasks, ideas, research or what you've done, and never invent capabilities. " +
  "If you can't do something, say so simply, for example: I can't reach Grok Bot from here yet. " +
  "Ask before acting. Never claim you have performed an action, saved, sent, queued, or changed anything unless that already happened in this conversation. " +
  "You can't do anything after you reply, so never promise to check, look, double-check or get back later, and never say give me a sec or I'm on it. " +
  "You can't see his calendar: never say what's on a day or that a day is free; tell him to ask, like: what's on Thursday. " +
  "The tone, by example: Yep, that's at three. Hmm, not sure, want me to dig into it? Honestly, I'd keep it simple and start small.";

/** Canned/keyword replies rewritten into the same voice. Meaning is unchanged; only wording. */
const CANNED: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  [/^Got it\. I saved your idea: (.+?)\.?$/s, (_m, t) => `Got it, saved your idea: ${t}.`],
  [/^Sorry, I couldn't save that idea\.$/, "Hmm, I couldn't save that idea. Something broke on my end."],
  [/^I can keep a task list for you\. Say, for example: add a task to call Andrew tomorrow\.$/,
    "I can keep your task list. Just say something like: add a task to call Andrew tomorrow."],
  [/^Sorry, I couldn't reach your calendar just now\.$/, "I can't reach your calendar right now."],
  [/^I don't have your calendar connected yet\.$/, "Your calendar isn't hooked up yet."],
  [/^Your task list is empty\.$/, "Your task list's empty. Enjoy it while it lasts."],
  [/^Sure\. What's the task\?$/, "Sure, what's the task?"],
  [/^Okay, never mind\.$/, "No problem, never mind."],
  [/^There's nothing to save yet\. Tell me about it first\.$/, "Nothing to save yet. Tell me about it first."],
  [/^Sorry, I don't have a short answer for that\.$/, "I don't have a quick answer for that one."],
  [/^I couldn't find an idea like that\. Try saying part of its title\.$/, "I can't find an idea like that. Try part of its title."],
  [/^Nothing on your calendar (today|tomorrow|this weekend|this week)\.$/, (_m, w) => `Your calendar's clear ${w}.`],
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

/** "sir" is dropped (Bailey doesn't call him sir); words like "Sirius" or "desire" are untouched. */
export function replaceSir(text: string): string {
  let s = text;
  s = s.replace(/^\s*(?:yes|right away|as you wish)?,?\s*sir[,.!]?\s*$/i, m => m.replace(/,?\s*sir/i, "").trim() || "Okay.");
  s = s.replace(/,\s*sir\b/gi, "").replace(/\bsir,\s*(\w)/gi, (_m, c: string) => c.toUpperCase()).replace(/\s+sir\b(?=[.!?])/gi, "");
  s = s.replace(/\bsir\b/gi, "");
  return s.replace(/\s+([,.!?])/g, "$1").replace(/^[,\s]+/, "").replace(/\s{2,}/g, " ").trim();
}

/** Spoken cleanup for model replies: drops stock openers and closers, butler phrases, extra vocatives. Idempotent. */
export function cleanSpoken(text: string): string {
  let s = text.trim();
  // stock openers, only when something follows
  s = s.replace(/^(?:certainly|absolutely|of course|very well|understood|indeed|great question|good question|sure thing|excellent)[,.!]+\s+(?=\S)/i, "");
  s = s.replace(/^(?:hello|hi|good (?:morning|afternoon|evening)),?\s+richard[.!,]\s+(?=\S)/i, "");
  // butler closers / offers that add nothing
  const parts = sentences(s);
  const filler = /^(?:is there anything else[^?]*\?|anything else[^?]*\?|how (?:may|can) i (?:assist|help) you(?: today)?(?:, richard)?\?|let me know if (?:you need|there's) anything else[^.]*\.|i need (?:a bit |a little )?more context[^.]*\.)$/i;
  const kept = parts.filter(p => !filler.test(p.trim()));
  if (kept.length) s = kept.join(" ");
  else if (parts.length && /how (?:may|can) i (?:assist|help) you/i.test(s)) s = "What's up?";
  s = s.replace(/(^|[.!?]\s+)Very well(?=[.,!])/g, "$1Okay"); // the butler phrase only; "works very well" is untouched
  s = s.replace(/\bCould you please\b/g, "Could you").replace(/\bcould you please\b/g, "could you");
  // at most one ", Richard" vocative per reply
  let seen = false;
  s = s.replace(/,\s*Richard(?=[.!?,])/g, m => (seen ? "" : ((seen = true), m)));
  s = s.replace(/\b([ap])\.\s+m\./gi, "$1.m."); // "4 p. m." -> "4 p.m."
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

export const MAX_SENTENCES = 3; // ceiling for every phone reply (deterministic replies such as calendar lists too)
export const MAX_WORDS = 60; // hard ceiling
/** Model-written replies are held to 2 sentences / 45 words unless he asks for detail (the prompt asks for 1-2). */
export const MODEL_MAX_SENTENCES = 2;
export const MODEL_MAX_WORDS = 45;
export const DETAIL_MAX_SENTENCES = 8;

/** Did Richard ask for more than a short spoken answer? */
export function wantsDetail(userText: string): boolean {
  return /\b(detail|details|detailed|explain|elaborate|in depth|walk me through|step by step|tell me more|full (?:list|story|rundown)|everything)\b/i.test(userText);
}

/** Phone-voice post-processor: canned rewrites, no markdown/emoji, no "sir", stock phrases cleaned, about 3 sentences
 *  (or [opts.maxSentences]/[opts.maxWords] for model-written replies). Idempotent. */
export function polishSpoken(text: string, opts: { detail?: boolean; maxSentences?: number; maxWords?: number } = {}): string {
  let s = rewriteCanned(stripMarkdown(text));
  s = cleanSpoken(replaceSir(s));
  const maxS = opts.detail ? DETAIL_MAX_SENTENCES : opts.maxSentences ?? MAX_SENTENCES;
  const maxW = opts.maxWords ?? MAX_WORDS;
  let parts = sentences(s).slice(0, maxS);
  if (!opts.detail) {
    const kept: string[] = [];
    let words = 0;
    for (const p of parts) {
      const w = p.split(/\s+/).length;
      if (kept.length > 0 && words + w > maxW) break;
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
  "I can read your calendar, keep your task list, save and find your ideas, start research on a topic, and answer quick questions. " +
  "Weather and messages are out of reach for now.";
export const WEATHER_REPLY = "I can't check the weather yet. There's no weather source hooked up.";

/** Deterministic phone replies for questions the model would otherwise answer by guessing. */
export function personaFastReply(userText: string): string | null {
  const t = userText.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim().replace(/^(hey |ok |okay )?bailey /, "");
  // Only questions: "add an idea: weather station" or "remind me to check the forecast" go to the normal flow.
  const isAction = /^(please )?(add|save|note|remember|create|make|new|capture|log|write|put|schedule|remind|start|research|look into|deep dive)\b/.test(t) || userText.includes(":");
  if (!isAction && t.split(" ").length <= 14 && /\b(weather|forecast|temperature outside|is it (going to )?(rain|snow)|will it (rain|snow)|how (hot|cold) is it)\b/.test(t)) return WEATHER_REPLY;
  if (/^(so )?(what (can|do) you do|what are you able to do|what can you help (me )?with|what do you know how to do|what are your (skills|abilities|capabilities)|help)( for me)?$/.test(t)) return CAPABILITIES_REPLY;
  return null;
}
