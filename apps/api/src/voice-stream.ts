// Phone voice turns: early first sentence (sentence-level streaming) and interrupted-reply handling (barge-in).
// Pure helpers; voice-turn-routes.ts wires them in. No DB, no network.
import { sentences } from "./persona.js";

/**
 * Watches streamed model text and calls [onSentence] once, as soon as the first sentence is complete (its end
 * punctuation is followed by a space or by the next sentence). A reply with no space after its only sentence emits
 * nothing early: the full reply arrives at the same moment anyway.
 */
export function firstSentenceTap(onSentence: (s: string) => void) {
  let buf = "";
  let fired = false;
  return (piece: string) => {
    if (fired) return;
    buf += piece;
    const lead = buf.trimStart();
    if (lead.startsWith("<")) return; // a <think> block or markup: wait for the full reply
    const parts = sentences(lead);
    // A sentence end followed by a space is complete even before the next word arrives (not "p.m. " or "Dr. ").
    const endedHere = parts.length === 1 && /[.!?]["'”’)]*\s+$/.test(lead)
      && !/\b(?:a\.m|p\.m|e\.g|i\.e|vs|Mr|Mrs|Ms|Dr|St|Jr|Sr)\.$/i.test(parts[0]!) && !/(?:^|\s)[A-Z]\.$/.test(parts[0]!);
    if (parts.length < 2 && !endedHere) return;
    fired = true;
    onSentence(parts[0]!);
  };
}

/** Body field the app sends when Richard talked over a reply: which reply was cut and how much he heard. */
export type Interrupted = { reply: string; heardChars: number };

/** "ok go on", "continue", "keep going", "carry on", "you were saying", "sorry, go on" (alone, not inside a request). */
export function isResumePhrase(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:hey |ok |okay )?bailey /, "").replace(/ bailey$/, "");
  return /^(?:(?:ok|okay|sorry|yes|yeah|yep|right|alright|all right|no|oh|go on)\s+)*(?:go on|continue|keep going|carry on|please continue|please go on|you were saying|as you were saying|what were you saying|finish what you were saying|finish your thought|go ahead and finish|sorry go on|resume)(?:\s+(?:please|then|bailey))*$/.test(t);
}

/** Where the cut reply resumes: from the start of the sentence he was hearing (so the thought isn't half a sentence). */
export function resumeFrom(reply: string, heardChars: number): string {
  const parts = sentences(reply);
  let pos = 0;
  let consumed = 0;
  for (const p of parts) {
    const at = reply.indexOf(p, pos);
    const end = (at < 0 ? pos : at) + p.length;
    if (heardChars < end - 2) return parts.slice(consumed).join(" ").trim(); // still inside this sentence
    pos = end;
    consumed++;
  }
  return "";
}

/** What Richard actually heard of the cut reply (whole sentences up to the cut point, then the partial one, marked). */
export function heardPart(reply: string, heardChars: number): string {
  const n = Math.max(0, Math.min(reply.length, Math.floor(heardChars)));
  if (n >= reply.length) return reply;
  const cut = reply.slice(0, n);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim() + " …";
}

/** System note for the model on the turn right after an interruption: answer the new words, don't resume the old reply. */
export function interruptNote(i: Interrupted): string {
  return "\n\nINTERRUPTION: Richard talked over your previous reply and it was cut off. He heard only this much of it: \"" +
    heardPart(i.reply, i.heardChars).slice(0, 400) + "\". Treat what he just said as the new thread and answer that. " +
    "Do not repeat or continue the cut reply unless he asks you to.";
}

/** NDJSON events for POST /voice/turn/stream. */
export type StreamEvent =
  | { type: "early"; text: string }
  | { type: "done"; sessionId: string; reply: string; rest: string; resumed?: boolean }
  | { type: "error"; error: string };
