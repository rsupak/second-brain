// Pause background jobs while Richard is talking (phone voice, Xiaozhi, or web chat).
// Workers skip new claims and, between Ollama calls, wait here so voice can take the inference lock.
// Jobs are never cancelled; a paused worker only continues after voice is idle, and only if it still owns the lease.
import type Database from "better-sqlite3";
import { setTimeout as sleep } from "node:timers/promises";

/** Default: pause while the last voice or web turn was within 3 minutes. */
export const DEFAULT_VOICE_PAUSE_IDLE_MS = 3 * 60_000;
export const DEFAULT_PAUSE_POLL_MS = 1_000;

export function voicePauseEnabled(): boolean {
  return process.env.VOICE_PAUSE_JOBS !== "0";
}

export function voicePauseIdleMs(): number {
  const v = Number(process.env.VOICE_PAUSE_IDLE_MS ?? DEFAULT_VOICE_PAUSE_IDLE_MS);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_VOICE_PAUSE_IDLE_MS;
}

/** Latest phone/Xiaozhi (channel=voice) or web-chat activity, including ended sessions. Null if none or the table is missing. */
export function lastInteractiveAt(db: Database.Database): number | null {
  try {
    const v = db.prepare(
      `SELECT MAX(last_activity_at) FROM conversation_sessions WHERE channel IN ('voice', 'web')`
    ).pluck().get() as number | null | undefined;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

export function isVoiceActive(db: Database.Database, now = Date.now()): boolean {
  if (!voicePauseEnabled()) return false;
  const last = lastInteractiveAt(db);
  return last !== null && now - last < voicePauseIdleMs();
}

/** Skip claiming a new job while voice is active. Does not touch a job already running. */
export function claimIfIdle<J>(db: Database.Database, claim: () => J | undefined, now = Date.now()): J | undefined {
  if (isVoiceActive(db, now)) return undefined;
  return claim();
}

export type VoicePauseCtl = {
  db: Database.Database;
  /** True only if this worker still holds an unexpired lease. */
  stillOwned: () => boolean;
  /** Extend the lease; must no-op and return false if this worker is no longer the owner. */
  renew: () => boolean;
  now?: () => number;
  pollMs?: number;
  log?: (msg: string) => void;
};

/**
 * Checkpoint between model calls: if voice is active, wait until it is idle, renewing the job lease
 * (only while still the owner). Returns "lost" if the lease expires or is taken; the caller must
 * not write or change job status. Never cancels the job. No-op when VOICE_PAUSE_JOBS=0.
 */
export async function yieldToVoice(ctl: VoicePauseCtl): Promise<"ok" | "lost"> {
  if (!voicePauseEnabled()) return "ok";
  const now = ctl.now ?? Date.now;
  const poll = ctl.pollMs ?? DEFAULT_PAUSE_POLL_MS;
  const pulse = (): boolean => ctl.stillOwned() && ctl.renew();
  if (!pulse()) return "lost";
  let logged = false;
  while (isVoiceActive(ctl.db, now())) {
    if (!logged) { ctl.log?.("voice pause: waiting for the conversation to go idle"); logged = true; }
    await sleep(Math.max(20, poll));
    if (!pulse()) return "lost";
  }
  if (logged) ctl.log?.("voice pause: conversation idle, resuming");
  return "ok";
}

/** Wrap an Ollama call so the worker waits (and renews) before acquiring the inference lock. */
export function withVoicePause<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  ctl: VoicePauseCtl
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    if (await yieldToVoice(ctl) === "lost") throw new VoicePauseLostError();
    return fn(...args);
  };
}

export class VoicePauseLostError extends Error {
  constructor(message = "Lease lost while paused for voice") {
    super(message);
    this.name = "VoicePauseLostError";
  }
}
