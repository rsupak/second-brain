// POST /voice/tts — device-token auth (same global guard as /command-center), streams audio/mpeg.
// Missing ElevenLabs key → 503. Vendor errors → 502. Bad body → 400. In-memory per-device rate limit + disk cache.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import {
  createElevenLabsClient,
  redactSecrets,
  TtsConfigError,
  TtsVendorError,
  type FetchLike,
} from "./elevenlabs.js";

export const TTS_RATE_LIMIT = { max: 30, windowMs: 60_000 };

export type TtsRuntime = {
  fetch?: FetchLike;
  getApiKey?: () => string | undefined;
  voiceId?: string;
  modelId?: string;
  cacheDir?: string;
  now?: () => number;
  rateLimit?: { max: number; windowMs: number };
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

let runtime: TtsRuntime = {};
const buckets = new Map<string, number[]>();

export function configureTts(opts: TtsRuntime) {
  runtime = { ...runtime, ...opts };
}

export function resetTts(opts: TtsRuntime = {}) {
  runtime = opts;
  buckets.clear();
}

const Body = z.object({
  text: z.string().trim().min(1).max(2000),
});

function cacheDir(): string {
  return runtime.cacheDir ?? process.env.TTS_CACHE_DIR ?? "./data/tts-cache";
}

function cacheKey(voice: string, model: string, text: string): string {
  return createHash("sha256").update(`${voice}\0${model}\0${text}`, "utf8").digest("hex");
}

function deviceKey(request: FastifyRequest): string {
  const raw = request.headers.authorization;
  const m = typeof raw === "string" ? raw.match(/^Bearer\s+(\S+)$/i) : null;
  if (m) return "tok:" + createHash("sha256").update(m[1]!, "utf8").digest("hex");
  return "ip:" + (request.ip || "unknown");
}

function allow(key: string, now: number, limit = runtime.rateLimit ?? TTS_RATE_LIMIT): boolean {
  const cut = now - limit.windowMs;
  const prev = (buckets.get(key) ?? []).filter((t) => t > cut);
  if (prev.length >= limit.max) {
    buckets.set(key, prev);
    return false;
  }
  prev.push(now);
  buckets.set(key, prev);
  return true;
}

async function readCache(dir: string, key: string): Promise<Buffer | null> {
  try {
    const p = join(dir, `${key}.mp3`);
    const st = await stat(p);
    if (!st.isFile() || st.size === 0) return null;
    return await readFile(p);
  } catch {
    return null;
  }
}

async function writeCache(dir: string, key: string, audio: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${key}.mp3`), audio, { mode: 0o600 });
}

export async function ttsRoutes(app: FastifyInstance) {
  app.post("/voice/tts", async (request, reply) => {
    const parsed = Body.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid text" });
    const now = (runtime.now ?? Date.now)();
    if (!allow(deviceKey(request), now)) {
      return reply.code(429).send({ error: "Too many voice requests" });
    }

    const getApiKey = runtime.getApiKey ?? (() => process.env.ELEVENLABS_API_KEY?.trim() || undefined);
    const client = createElevenLabsClient({
      fetch: runtime.fetch,
      getApiKey,
      voiceId: runtime.voiceId,
      modelId: runtime.modelId,
      log: runtime.log ?? ((msg, fields) => request.log.info(fields ?? {}, msg)),
    });
    const voice = client.voiceId();
    const preferred = client.preferredModel();
    const key = cacheKey(voice, preferred, parsed.data.text);
    const dir = cacheDir();
    const hit = await readCache(dir, key);
    if (hit) {
      reply.header("x-tts-cache", "hit");
      reply.header("x-tts-model", preferred);
      return reply.type("audio/mpeg").send(Readable.from(hit));
    }

    if (!getApiKey()) {
      return reply.code(503).send({ error: "Voice unavailable: server has no ElevenLabs key" });
    }

    // Streamed by default: audio is passed through as ElevenLabs sends it (the phone app already reads the whole
    // body, so no app change is needed). The cache is written only when the stream completes. TTS_STREAM=0 buffers.
    if (process.env.TTS_STREAM !== "0") {
      try {
        const result = await client.speakStream(parsed.data.text);
        const chunks: Buffer[] = [];
        const tee = new Transform({
          transform(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(null, chunk); },
          flush(cb) {
            const audio = Buffer.concat(chunks);
            if (!audio.length) return cb();
            const writes = [writeCache(dir, key, audio)];
            if (result.model !== preferred) writes.push(writeCache(dir, cacheKey(voice, result.model, parsed.data.text), audio));
            Promise.all(writes).then(() => cb(), () => cb()); // a cache write failure never breaks playback
          },
        });
        const src = Readable.fromWeb(result.stream as any);
        src.on("error", (e) => { request.log.warn({ err: redactSecrets(String((e as Error)?.message ?? e), getApiKey()) }, "tts stream error"); tee.destroy(e as Error); });
        tee.on("close", () => { if (!src.readableEnded) src.destroy(); }); // client went away: stop reading the vendor
        reply.header("x-tts-cache", "miss");
        reply.header("x-tts-model", result.model);
        reply.header("x-tts-stream", "1");
        return reply.type("audio/mpeg").send(src.pipe(tee));
      } catch (err) {
        return ttsError(err);
      }
    }

    try {
      const result = await client.speak(parsed.data.text);
      // Store under the preferred-model key so a fallback still serves later requests without a vendor call.
      await writeCache(dir, key, result.audio);
      if (result.model !== preferred) await writeCache(dir, cacheKey(voice, result.model, parsed.data.text), result.audio);
      reply.header("x-tts-cache", "miss");
      reply.header("x-tts-model", result.model);
      return reply.type("audio/mpeg").send(Readable.from(result.audio));
    } catch (err) {
      return ttsError(err);
    }

    function ttsError(err: unknown) {
      const keyForRedact = getApiKey();
      if (err instanceof TtsConfigError) {
        return reply.code(503).send({ error: "Voice unavailable: server has no ElevenLabs key" });
      }
      const raw = err instanceof Error ? err.message : "Text-to-speech failed";
      const message = redactSecrets(raw, keyForRedact);
      if (err instanceof TtsVendorError && err.status === 429) {
        return reply.code(502).send({ error: "Voice service is busy" });
      }
      request.log.warn({ err: message }, "tts vendor error");
      return reply.code(502).send({ error: "Voice service failed" });
    }
  });
}
