import Database from "better-sqlite3";
import { createInferenceLock, LOCK_NAME, type LockCallOptions } from "./inference-lock.js";

export class InferenceLockMissingError extends Error {
  constructor(dbPath: string) {
    super(
      `inference_lock table or '${LOCK_NAME}' row is missing in ${dbPath}. ` +
      `Run: BRAIN_DB=${dbPath} ./node_modules/.bin/tsx apps/api/src/migrate-inference-lock.ts`
    );
    this.name = "InferenceLockMissingError";
  }
}

let inferenceLock: ReturnType<typeof createInferenceLock> | undefined;
let lockHooks: Pick<LockCallOptions, "onAcquire" | "onRelease"> = {};

/** Optional instrumentation for tests. Does not change locking behavior. */
export function setInferenceLockHooks(hooks: Pick<LockCallOptions, "onAcquire" | "onRelease">) {
  lockHooks = hooks;
}

function getInferenceLock() {
  if (inferenceLock) return inferenceLock;
  const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
  const db = new Database(dbPath);
  db.pragma("busy_timeout = 5000");
  const hasTable = db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inference_lock'`
  ).get();
  const hasRow = hasTable &&
    db.prepare(`SELECT 1 FROM inference_lock WHERE name = ?`).get(LOCK_NAME);
  if (!hasRow) {
    db.close();
    throw new InferenceLockMissingError(dbPath);
  }
  inferenceLock = createInferenceLock(db);
  return inferenceLock;
}

interface OllamaMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface GenerateOptions {
  format?: "json";
  temperature?: number;
  numPredict?: number;
  timeoutMs?: number;
  /** Optional context window; defaults to 2048 (unchanged behavior). */
  numCtx?: number;
  /** Optional model override; defaults to qwen3:4b (unchanged behavior). */
  model?: string;
  /** Optional Ollama think flag; defaults to false (unchanged behavior). */
  think?: boolean;
  /** Optional Ollama keep_alive (e.g. "30m", "-1" = forever). Unset keeps Ollama's default (5m). */
  keepAlive?: string;
}

/** How long Ollama keeps the voice/chat model loaded after a phone or chat turn (env VOICE_KEEP_ALIVE, default 30m). */
export function voiceKeepAlive(): string | undefined {
  const v = (process.env.VOICE_KEEP_ALIVE ?? "30m").trim();
  return v === "" || v === "default" ? undefined : v;
}

export async function generateResponse(
  messages: OllamaMessage[],
  options: GenerateOptions = {}
): Promise<string> {
  return getInferenceLock().withInferenceLock(
    lockSignal => callOllama(messages, options, lockSignal),
    lockHooks
  );
}

async function callOllama(
  messages: OllamaMessage[],
  options: GenerateOptions,
  lockSignal: AbortSignal
): Promise<string> {
  const response = await fetch(
    "http://127.0.0.1:11434/api/chat",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: options.model ?? "qwen3:4b",
        messages,
        stream: false,
        think: options.think ?? false,
        ...(options.keepAlive ? { keep_alive: /^-?\d+$/.test(options.keepAlive) ? Number(options.keepAlive) : options.keepAlive } : {}),
        ...(options.format
          ? { format: options.format }
          : {}),
        options: {
          temperature: options.temperature ?? 0.2,
          num_ctx: options.numCtx ?? 2048,
          num_predict: options.numPredict ?? 700
        }
      }),
      signal: AbortSignal.any([
        lockSignal,
        AbortSignal.timeout(options.timeoutMs ?? 300000)
      ])
    }
  );

  if (!response.ok) {
    const details = await response.text();

    throw new Error(
      `Ollama request failed (${response.status}): ${details}`
    );
  }

  const data = await response.json() as {
    message?: {
      content?: string;
    };
    done_reason?: string;
  };

  const content = (data.message?.content ?? "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^[\s\S]*?<\/think>/, "")
    .trim();

  if (!content) {
    throw new Error(
      `Ollama returned empty content. Completion reason: ${
        data.done_reason ?? "unknown"
      }`
    );
  }

  if (
    options.format === "json" &&
    data.done_reason !== "stop"
  ) {
    throw new Error(
      `Ollama did not finish JSON generation. Reason: ${
        data.done_reason ?? "unknown"
      }. Output preview: ${content.slice(0, 250)}`
    );
  }

  return content;
}

/**
 * Embeddings through the same cross-process inference lock as generateResponse().
 * Returns one vector per input, in order.
 */
export async function embedTexts(
  inputs: string[],
  options: { model?: string; timeoutMs?: number } = {}
): Promise<number[][]> {
  if (inputs.length === 0) return [];
  return getInferenceLock().withInferenceLock(async lockSignal => {
    const response = await fetch("http://127.0.0.1:11434/api/embed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: options.model ?? "qwen3-embedding:0.6b", input: inputs }),
      signal: AbortSignal.any([lockSignal, AbortSignal.timeout(options.timeoutMs ?? 120000)])
    });
    if (!response.ok) {
      throw new Error(`Embedding failed (${response.status}): ${await response.text()}`);
    }
    const data = await response.json() as { embeddings?: number[][] };
    const vectors = data.embeddings ?? [];
    if (vectors.length !== inputs.length ||
        !vectors.every(v => v.length > 0 && v.every(Number.isFinite))) {
      throw new Error("Invalid embeddings returned by Ollama");
    }
    return vectors;
  }, lockHooks);
}

/** Loads [model] into Ollama ahead of the first phone turn (no inference, nothing generated), so that turn skips the
 *  ~8 s cold load. Skips when another job holds the inference lock (never swaps the model out from under research or
 *  expansion) and when the model is already loaded. Returns what happened. */
export async function warmModel(model: string, o: {
  keepAlive?: string; numCtx?: number; fetchFn?: typeof fetch;
  lock?: { tryAcquire(owner: string, leaseMs?: number): boolean; release(owner: string): boolean };
} = {}): Promise<"loaded" | "already" | "busy" | "failed"> {
  const f = o.fetchFn ?? fetch; const lock = o.lock ?? getInferenceLock(); const owner = `warm:${process.pid}:${Date.now()}`;
  if (!lock.tryAcquire(owner, 90_000)) return "busy";
  try {
    const ps = await f("http://127.0.0.1:11434/api/ps", { signal: AbortSignal.timeout(2_000) });
    if (ps.ok) { const j = await ps.json() as { models?: Array<{ name?: string; model?: string }> }; if ((j.models ?? []).some(m => m.name === model || m.model === model)) return "already"; }
    const keep = o.keepAlive;
    const r = await f("http://127.0.0.1:11434/api/generate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...(keep ? { keep_alive: /^-?\d+$/.test(keep) ? Number(keep) : keep } : {}), options: { num_ctx: o.numCtx ?? 4096 } }),
      signal: AbortSignal.timeout(60_000),
    });
    await r.text().catch(() => "");
    return r.ok ? "loaded" : "failed";
  } catch { return "failed"; }
  finally { lock.release(owner); }
}

/**
 * Streaming variant of [generateResponse] for the phone voice path: same inference lock, same options, but Ollama
 * streams tokens and [onDelta] gets each piece as it arrives. Resolves with the full reply (think blocks removed).
 */
export async function generateResponseStream(
  messages: OllamaMessage[],
  options: GenerateOptions = {},
  onDelta: (piece: string) => void = () => {},
): Promise<string> {
  return getInferenceLock().withInferenceLock(
    lockSignal => callOllamaStream(messages, options, lockSignal, onDelta),
    lockHooks
  );
}

async function callOllamaStream(
  messages: OllamaMessage[],
  options: GenerateOptions,
  lockSignal: AbortSignal,
  onDelta: (piece: string) => void,
): Promise<string> {
  const response = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: options.model ?? "qwen3:4b",
      messages,
      stream: true,
      think: options.think ?? false,
      ...(options.keepAlive ? { keep_alive: /^-?\d+$/.test(options.keepAlive) ? Number(options.keepAlive) : options.keepAlive } : {}),
      options: {
        temperature: options.temperature ?? 0.2,
        num_ctx: options.numCtx ?? 2048,
        num_predict: options.numPredict ?? 700,
      },
    }),
    signal: AbortSignal.any([lockSignal, AbortSignal.timeout(options.timeoutMs ?? 300000)]),
  });
  if (!response.ok || !response.body) {
    const details = await response.text();
    throw new Error(`Ollama request failed (${response.status}): ${details}`);
  }
  const decoder = new TextDecoder();
  let buf = "";
  let full = "";
  let doneReason: string | undefined;
  const take = (line: string) => {
    if (!line.trim()) return;
    const data = JSON.parse(line) as { message?: { content?: string }; done?: boolean; done_reason?: string };
    const piece = data.message?.content ?? "";
    if (piece) { full += piece; onDelta(piece); }
    if (data.done) doneReason = data.done_reason;
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) { take(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
  }
  take(buf + decoder.decode());
  const content = full.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "").trim();
  if (!content) throw new Error(`Ollama returned empty content. Completion reason: ${doneReason ?? "unknown"}`);
  return content;
}
