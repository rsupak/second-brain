// Voice pause: workers skip new claims while Richard is talking, a running job waits at a
// checkpoint (between model calls) without losing its lease, and never overwrites a job it
// no longer owns. VOICE_PAUSE_JOBS=0 disables. Tests use a DB copy only.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-voice-pause.ts
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB; const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) {
  console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2);
}
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }

import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ensureConversationTables } from "./conversations.js";
import { createExpansionJobStore } from "./expansion-jobs.js";
import { createEvaluationJobStore } from "./evaluation-jobs.js";
import { createResearchJobStore } from "./research-jobs.js";
import { createSkillStore } from "./skill-jobs.js";
import { ensureSkillTables } from "./skills-schema.js";
import { ensureInferenceLockTable, createInferenceLock } from "./inference-lock.js";
import {
  claimIfIdle, isVoiceActive, lastInteractiveAt, yieldToVoice, withVoicePause,
  voicePauseEnabled, VoicePauseLostError, DEFAULT_VOICE_PAUSE_IDLE_MS
} from "./voice-pause.js";

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");
ensureConversationTables(db);
ensureSkillTables(db);
ensureInferenceLockTable(db);

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d));
};

const prevPause = process.env.VOICE_PAUSE_JOBS;
const prevIdle = process.env.VOICE_PAUSE_IDLE_MS;
const restoreEnv = () => {
  if (prevPause === undefined) delete process.env.VOICE_PAUSE_JOBS; else process.env.VOICE_PAUSE_JOBS = prevPause;
  if (prevIdle === undefined) delete process.env.VOICE_PAUSE_IDLE_MS; else process.env.VOICE_PAUSE_IDLE_MS = prevIdle;
};
process.env.VOICE_PAUSE_JOBS = "1";
process.env.VOICE_PAUSE_IDLE_MS = "300"; // 300 ms so tests don't wait 3 minutes

const putSession = (channel: "voice" | "web", last: number, ended = false) => {
  const id = randomUUID();
  db.prepare(`INSERT INTO conversation_sessions (id, channel, started_at, last_activity_at, ended_at, end_reason)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, channel, last, last, ended ? last : null, ended ? "done" : null);
  return id;
};
const clearSessions = () => { db.exec(`DELETE FROM conversation_links; DELETE FROM conversation_turns; DELETE FROM conversation_sessions`); };
const ideaId = () => {
  const id = randomUUID();
  // ideas table is present on a live backup; if not, skip idea-backed stores later
  const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='ideas'`).get();
  if (has) {
    db.prepare(`INSERT INTO ideas (id, project_id, parent_id, title, content, origin, depth) VALUES (?, NULL, NULL, 'Pause test idea', 'test', 'user', 0)`)
      .run(id);
  }
  return id;
};

clearSessions();
check("no sessions: not active", isVoiceActive(db) === false && lastInteractiveAt(db) === null);
const t0 = Date.now();
putSession("voice", t0);
check("recent phone voice session is active", isVoiceActive(db, t0 + 50) === true);
check("idle after VOICE_PAUSE_IDLE_MS", isVoiceActive(db, t0 + 301) === false);
clearSessions();
putSession("web", Date.now());
check("recent web chat also counts as active", isVoiceActive(db) === true);
clearSessions();
putSession("voice", Date.now(), true);
check("ended voice session still counts (last activity, not open-session only)", isVoiceActive(db) === true);
clearSessions();

// --- claims skipped during voice, allowed when idle, on all four stores ---
const hasIdeas = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='ideas'`).get();
const hasJobs = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'`).get();
check("backup has ideas and jobs tables", hasIdeas && hasJobs);
if (hasIdeas && hasJobs) {
  const iid = ideaId();
  const expand = createExpansionJobStore(db);
  const ev = createEvaluationJobStore(db);
  const research = createResearchJobStore(db);
  const skills = createSkillStore(db);

  // queue one of each
  db.prepare(`INSERT INTO jobs (id, type, payload, status, run_after) VALUES (?, 'expand_idea', ?, 'pending', 0)`)
    .run(randomUUID(), JSON.stringify({ ideaId: iid }));
  // evaluation_jobs
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='evaluation_jobs'`).get()) {
    ev; // store already created (creates table if needed)
    db.prepare(`INSERT INTO evaluation_jobs (id, idea_id, status, run_after, attempts) VALUES (?, ?, 'pending', 0, 0)`)
      .run(randomUUID(), iid);
  }
  const researchId = research.enqueue(iid);
  const skill = skills.create(iid);

  clearSessions();
  putSession("voice", Date.now());
  check("expand: claim skipped while voice is active", claimIfIdle(db, () => expand.claim()) === undefined);
  check("evaluate: claim skipped while voice is active", claimIfIdle(db, () => ev.claim()) === undefined);
  check("research: claim skipped while voice is active", claimIfIdle(db, () => research.claim()) === undefined);
  check("deep-dive: claim skipped while voice is active", claimIfIdle(db, () => skills.claim()) === undefined);

  clearSessions(); // idle
  const c1 = claimIfIdle(db, () => expand.claim());
  const c2 = claimIfIdle(db, () => ev.claim());
  const c3 = claimIfIdle(db, () => research.claim());
  const c4 = claimIfIdle(db, () => skills.claim());
  check("all four stores claim when voice is idle", !!(c1 && c2 && c3 && c4), { expand: !!c1, ev: !!c2, research: !!c3, dive: !!c4 });

  // release claimed jobs so later tests can use stores; don't complete them (would need results)
  // We'll use fresh jobs for the running-job tests below.

  // --- running job pauses at checkpoint and resumes; lease is renewed ---
  const rJob = c3!;
  // Make the lease expire in 200ms unless renewed.
  const leaseShort = Date.now() + 200;
  db.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ?`).run(leaseShort, rJob.id);
  putSession("voice", Date.now());
  const calls: string[] = [];
  const ctl = {
    db,
    stillOwned: () => research.owns(rJob),
    renew: () => research.renew(rJob, 10_000),
    pollMs: 40,
    log: (m: string) => calls.push(m)
  };
  const started = Date.now();
  const waiter = yieldToVoice(ctl);
  // After 250ms the original lease would have expired; session is still "active" (idle=300ms).
  await sleep(260);
  check("while paused, renew keeps the lease owned", research.owns(rJob) === true);
  const leaseMid = db.prepare(`SELECT lease_until FROM jobs WHERE id = ?`).pluck().get(rJob.id) as number;
  check("lease was extended during the pause", leaseMid > leaseShort && leaseMid > Date.now(), { leaseShort, leaseMid });
  // Let the session fall idle (VOICE_PAUSE_IDLE_MS=300, session started ~260ms ago) and waiter should finish shortly after.
  const result = await waiter;
  const elapsed = Date.now() - started;
  check("yieldToVoice returns ok after idle", result === "ok", result);
  check("idle resume waits about the configured window, not the default 3 min", elapsed >= 250 && elapsed < 2000, { elapsed, idleMs: 300 });
  check("pause was logged then resumed", calls.some(c => /waiting/.test(c)) && calls.some(c => /resuming/.test(c)), calls);
  check("after resume the job is still running and owned", (db.prepare(`SELECT status FROM jobs WHERE id = ?`).pluck().get(rJob.id) as string) === "running" && research.owns(rJob));

  // --- no lease loss/overwrite: expired lease is not renewed; a new owner is safe ---
  const r2id = research.enqueue(ideaId());
  const first = research.claim()!;
  check("second research job claimed for overwrite test", first.id === r2id);
  db.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ?`).run(Date.now() - 1, first.id); // expire
  check("renew refuses after the lease expired", research.renew(first) === false && research.owns(first) === false);
  const second = research.claim()!;
  check("another worker can claim the expired job", second.id === first.id && second.lease_owner !== first.lease_owner);
  const lost = await yieldToVoice({
    db, stillOwned: () => research.owns(first), renew: () => research.renew(first), pollMs: 20
  });
  check("paused original owner sees 'lost' and must not write", lost === "lost", lost);
  let completeThrew = false;
  try { research.complete(first, JSON.parse(first.payload).ideaId, [], { stolen: true }); }
  catch { completeThrew = true; }
  check("original owner cannot complete after losing the lease", completeThrew);
  const fail = research.fail(first, "should not stick");
  check("original owner fail() does not change status (different lease_owner)", fail.owned === false);
  const status = db.prepare(`SELECT status, lease_owner, result FROM jobs WHERE id = ?`).get(second.id) as { status: string; lease_owner: string; result: string | null };
  check("job stays running under the new owner, no overwritten result", status.status === "running" && status.lease_owner === second.lease_owner && status.result == null, status);

  // --- disabled flag ---
  putSession("voice", Date.now());
  process.env.VOICE_PAUSE_JOBS = "0";
  check("VOICE_PAUSE_JOBS=0: voicePauseEnabled is false", voicePauseEnabled() === false);
  check("VOICE_PAUSE_JOBS=0: isVoiceActive is false even with a recent session", isVoiceActive(db) === false);
  // queue a new expand and show claimIfIdle does not skip
  db.prepare(`INSERT INTO jobs (id, type, payload, status, run_after) VALUES (?, 'expand_idea', ?, 'pending', 0)`)
    .run(randomUUID(), JSON.stringify({ ideaId: iid }));
  const whenOff = claimIfIdle(db, () => expand.claim());
  check("VOICE_PAUSE_JOBS=0: claims are not skipped", !!whenOff);
  const y = await yieldToVoice({ db, stillOwned: () => true, renew: () => true, pollMs: 20 });
  check("VOICE_PAUSE_JOBS=0: yieldToVoice is a no-op (ok immediately)", y === "ok");
  process.env.VOICE_PAUSE_JOBS = "1";

  // --- withVoicePause wraps a model call; a concurrent lock-taker gets the lock first ---
  // Before (no pause): a worker immediately takes the inference lock for the next call.
  // After (pause): the worker yields, so a "voice" acquire finishes quickly.
  // Two lock instances (like the API process vs a worker process): only the DB row is shared, not the in-process queue.
  const lockW = createInferenceLock(db);
  const lockV = createInferenceLock(db);
  const holdMs = 250;
  const workerCall = async (label: string, pause: boolean) => {
    const fn = async () => {
      const owner = `worker-${label}`;
      await lockW.acquire(owner, { timeoutMs: 5_000, leaseMs: 5_000 });
      try { await sleep(holdMs); } finally { lockW.release(owner); }
      return label;
    };
    return pause
      ? withVoicePause(fn, { db, stillOwned: () => true, renew: () => true, pollMs: 30 })()
      : fn();
  };
  const voiceAcquire = async () => {
    const t = Date.now();
    const owner = `voice-${randomUUID()}`;
    await lockV.acquire(owner, { timeoutMs: 5_000, leaseMs: 2_000 });
    const waited = Date.now() - t;
    lockV.release(owner);
    return waited;
  };

  // before: no recent session, VOICE_PAUSE_JOBS=0 so worker doesn't yield
  clearSessions();
  process.env.VOICE_PAUSE_JOBS = "0";
  const beforeRun = workerCall("before", false);
  await sleep(20); // worker is in the lock
  const beforeWait = await voiceAcquire();
  await beforeRun;
  process.env.VOICE_PAUSE_JOBS = "1";

  // after: recent session, worker yields at the checkpoint; voice should not wait the hold
  putSession("voice", Date.now());
  const afterStarted = Date.now();
  const afterRun = workerCall("after", true);
  await sleep(40); // worker is in yieldToVoice, not holding the lock
  const afterWait = await voiceAcquire();
  // let the session go idle so the worker can finish (don't leave a hanging promise)
  db.prepare(`UPDATE conversation_sessions SET last_activity_at = ?`).run(Date.now() - 1_000);
  await afterRun;
  const afterTotal = Date.now() - afterStarted;

  check("before: voice waits for the in-flight worker call (~hold time)", beforeWait >= holdMs - 40, { beforeWait, holdMs });
  check("after: voice acquires immediately while the worker is paused", afterWait < 80, { afterWait, afterTotal });

  console.log(`\nlatency (ms): voice waiting on a running research-like hold: before=${beforeWait} after=${afterWait} (hold=${holdMs})`);
}

check("default idle window is 3 minutes", DEFAULT_VOICE_PAUSE_IDLE_MS === 180_000);

restoreEnv();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
