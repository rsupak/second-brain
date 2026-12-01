// POST /voice/tts: device auth, validation, 503 without a key, streaming, cache, no secrets in responses or logs.
// Runs on a BRAIN_DB copy; never writes the live DB; vendor is stubbed (no real ElevenLabs calls).
// Usage: sqlite3 data/brain.sqlite ".backup /tmp/brain-tts.sqlite" && BRAIN_DB=/tmp/brain-tts.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-tts-routes.ts
import "dotenv/config";
import { realpathSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dbPath = process.env.BRAIN_DB;
const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) {
  console.error("Refusing: set BRAIN_DB to a copy");
  process.exit(2);
}
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") {
  console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1");
  process.exit(2);
}

// Never use a real vendor key in this process. The stubbed client supplies a fake one when needed.
delete process.env.ELEVENLABS_API_KEY;

const FAKE_KEY = "test-elevenlabs-key-NOT-REAL-xyz";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  ok ? pass++ : fail++;
  // Never print secrets; only print small safe details.
  let extra = "";
  if (d !== undefined) {
    const s = typeof d === "string" ? d : JSON.stringify(d);
    extra = s.includes(FAKE_KEY) ? " <redacted>" : s;
  }
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, extra);
};

function leaked(s: string): boolean {
  return s.includes(FAKE_KEY) || s.includes("xi-api-key=") && s.toLowerCase().includes(FAKE_KEY.toLowerCase());
}

const cacheDir = mkdtempSync(join(tmpdir(), "tts-cache-"));
const logs: string[] = [];
const log = (msg: string, fields?: Record<string, unknown>) => {
  logs.push(JSON.stringify({ msg, fields }));
};

type FetchCall = { url: string; model: string; hasKeyHeader: boolean };
let calls: FetchCall[] = [];
let fetchMode: "ok" | "reject-preferred" | "fail" | "chunks" | "break" = "ok";
const PREFERRED = "eleven_flash_v2_5";
const AUDIO = Buffer.from("ID3FAKE-MP3-AUDIO-BYTES");

const stubFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  const keyHeader = headers.get("xi-api-key") ?? "";
  const body = init?.body ? JSON.parse(String(init.body)) as { model_id?: string; text?: string } : {};
  const model = body.model_id ?? "";
  calls.push({ url, model, hasKeyHeader: keyHeader.length > 0 });
  if (keyHeader === FAKE_KEY) {
    // Fine; do not record the value.
  }
  if (fetchMode === "fail") {
    return new Response(JSON.stringify({ detail: { status: "error", message: `failed with ${FAKE_KEY}` } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  if (fetchMode === "chunks" || fetchMode === "break") {
    const mode = fetchMode;
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(new Uint8Array(Buffer.from("ID3PART1-")));
        await new Promise(r => setTimeout(r, 30));
        if (mode === "break") { c.error(new Error("vendor connection reset")); return; }
        c.enqueue(new Uint8Array(Buffer.from("PART2")));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "audio/mpeg" } });
  }
  if (fetchMode === "reject-preferred" && model === PREFERRED) {
    return new Response(JSON.stringify({ detail: { status: "invalid_model", message: `model_id ${PREFERRED} is not supported` } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(AUDIO, { status: 200, headers: { "content-type": "audio/mpeg" } });
};

const { resetTts, configureTts } = await import("./tts-routes.js");
resetTts({
  fetch: stubFetch,
  getApiKey: () => undefined,
  cacheDir,
  log,
});

const { app } = await import("./server.js");
await app.ready();

const Database = (await import("better-sqlite3")).default;
const { createDeviceTokenStore } = await import("./device-auth.js");
const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");
const store = createDeviceTokenStore(db);
const issued = store.issue("tts-test");
const auth = { authorization: `Bearer ${issued.token}` };
const remote = "100.64.1.2";

const noAuth = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, payload: { text: "Hello sir." } });
check("POST /voice/tts from a tailnet IP without a token is 401", noAuth.statusCode === 401, noAuth.statusCode);
check("401 body has no fake key", !leaked(noAuth.body) && !noAuth.body.includes(issued.token));

const badBody = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "" },
});
check("POST /voice/tts with empty text is 400", badBody.statusCode === 400, badBody.statusCode);

const tooLong = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "x".repeat(2001) },
});
check("POST /voice/tts with text over 2000 chars is 400", tooLong.statusCode === 400, tooLong.statusCode);

const missing = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { nope: true },
});
check("POST /voice/tts with no text is 400", missing.statusCode === 400, missing.statusCode);

configureTts({ fetch: stubFetch, getApiKey: () => undefined, cacheDir, log });
const noKey = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "Good afternoon, sir." },
});
check("POST /voice/tts without an API key is 503", noKey.statusCode === 503, noKey.statusCode);
check("503 message names the missing key without exposing one", noKey.json().error === "Voice unavailable: server has no ElevenLabs key" && !leaked(noKey.body));
check("503 does not call the vendor", calls.length === 0, calls.length);

configureTts({ fetch: stubFetch, getApiKey: () => FAKE_KEY, cacheDir, log });
calls = [];
const ok = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "Good afternoon, sir. Your briefing is ready." },
});
check("POST /voice/tts 200 streams audio/mpeg", ok.statusCode === 200 && String(ok.headers["content-type"]).includes("audio/mpeg"), ok.statusCode);
check("200 body is the vendor audio bytes", Buffer.from(ok.rawPayload).equals(AUDIO));
check("200 reports the model (Flash by default), a cache miss and a streamed reply", ok.headers["x-tts-model"] === PREFERRED && ok.headers["x-tts-cache"] === "miss" && ok.headers["x-tts-stream"] === "1", { model: ok.headers["x-tts-model"], cache: ok.headers["x-tts-cache"] });
check("vendor was called once", calls.length === 1, calls.length);
check("vendor URL is the stream endpoint", /\/v1\/text-to-speech\/cgSgspJ2msm6clMCkdW9\/stream/.test(calls[0]?.url ?? "") && /output_format=mp3_44100_128/.test(calls[0]?.url ?? ""));
check("responses and captured logs do not contain the key", !leaked(ok.body) && !logs.some(leaked) && !leaked(JSON.stringify(ok.headers)));

const before = calls.length;
const hit = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "Good afternoon, sir. Your briefing is ready." },
});
check("cache hit returns 200 audio/mpeg", hit.statusCode === 200 && String(hit.headers["content-type"]).includes("audio/mpeg") && Buffer.from(hit.rawPayload).equals(AUDIO));
check("cache hit skips the vendor", calls.length === before && hit.headers["x-tts-cache"] === "hit", { calls: calls.length, cache: hit.headers["x-tts-cache"] });

calls = [];
const pcm = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "Good afternoon, sir. Your briefing is ready.", format: "pcm_22050" },
});
check("format pcm_22050 returns audio/pcm and asks the vendor for PCM", pcm.statusCode === 200 && String(pcm.headers["content-type"]).includes("audio/pcm")
  && pcm.headers["x-audio-format"] === "pcm_22050;s16le;mono" && /output_format=pcm_22050/.test(calls[0]?.url ?? ""), { status: pcm.statusCode, type: pcm.headers["content-type"], url: (calls[0]?.url ?? "").replace(/^.*\?/, "?") });
check("PCM is cached separately from MP3 (same text missed the MP3 cache)", calls.length === 1 && pcm.headers["x-tts-cache"] === "miss", calls.length);
const pcmHit = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Good afternoon, sir. Your briefing is ready.", format: "pcm_22050" } });
check("PCM cache hit is still audio/pcm", pcmHit.headers["x-tts-cache"] === "hit" && String(pcmHit.headers["content-type"]).includes("audio/pcm") && calls.length === 1);
const badFmt = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Hi", format: "wav" } });
check("unknown format is 400", badFmt.statusCode === 400, badFmt.statusCode);

fetchMode = "fail";
calls = [];
const vendorFail = await app.inject({
  method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth,
  payload: { text: "A different briefing so the cache misses." },
});
check("vendor error is 502", vendorFail.statusCode === 502, vendorFail.statusCode);
check("502 body and logs do not contain the key or vendor secret echo", !leaked(vendorFail.body) && !logs.some(leaked) && !vendorFail.body.includes("failed with"));
fetchMode = "ok";

const { createElevenLabsClient } = await import("./elevenlabs.js");
fetchMode = "reject-preferred";
calls = [];
const fallbackLogs: string[] = [];
const client = createElevenLabsClient({
  fetch: stubFetch,
  getApiKey: () => FAKE_KEY,
  log: (msg, fields) => fallbackLogs.push(JSON.stringify({ msg, fields })),
});
const spoken = await client.speak("Fallback please.");
check("client falls back when the preferred model is rejected", spoken.model === "eleven_multilingual_v2" && spoken.audio.equals(AUDIO), spoken.model);
check("fallback tried the Flash default then eleven_multilingual_v2", calls.map((c) => c.model).join(",") === `${PREFERRED},eleven_multilingual_v2`, calls.map((c) => c.model).join(","));
check("fallback logs which model was used and do not leak the key", fallbackLogs.some((l) => l.includes("eleven_multilingual_v2")) && !fallbackLogs.some(leaked));
fetchMode = "ok";

// streamed fallback through the route
fetchMode = "reject-preferred"; calls = [];
const sfb = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Streamed fallback please." } });
check("streamed path also falls back when the preferred model is rejected", sfb.statusCode === 200 && sfb.headers["x-tts-model"] === "eleven_multilingual_v2" && Buffer.from(sfb.rawPayload).equals(AUDIO), { code: sfb.statusCode, model: sfb.headers["x-tts-model"] });
fetchMode = "ok";

// streaming: chunks pass through; cached only when the stream completes
const { readdirSync } = await import("node:fs");
const cacheCount = () => readdirSync(cacheDir).length;
fetchMode = "chunks"; calls = [];
let c0 = cacheCount();
const st = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Chunked audio please." } });
check("streamed reply passes every vendor chunk through in order", st.statusCode === 200 && Buffer.from(st.rawPayload).toString() === "ID3PART1-PART2", Buffer.from(st.rawPayload).toString());
check("a completed stream is cached once it ends", cacheCount() === c0 + 1, { before: c0, after: cacheCount() });
fetchMode = "break"; calls = [];
c0 = cacheCount();
const br = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Broken stream please." } }).catch((e: Error) => ({ statusCode: -1, rawPayload: Buffer.alloc(0), err: e.message } as any));
check("a stream that breaks midway is never cached", cacheCount() === c0, { code: br.statusCode, cache: cacheCount() - c0 });
fetchMode = "ok";

// buffered mode and model override still work
process.env.TTS_STREAM = "0"; calls = [];
const buf = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Buffered please." } });
check("TTS_STREAM=0 buffers as before", buf.statusCode === 200 && !buf.headers["x-tts-stream"] && Buffer.from(buf.rawPayload).equals(AUDIO), buf.statusCode);
delete process.env.TTS_STREAM;
process.env.PHONE_TTS_MODEL = "eleven_v4"; calls = [];
const v4 = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Use version four please." } });
check("PHONE_TTS_MODEL=eleven_v4 brings back the v4 model", v4.statusCode === 200 && calls[0]?.model === "eleven_v4" && v4.headers["x-tts-model"] === "eleven_v4", calls.map(c => c.model));
delete process.env.PHONE_TTS_MODEL;
check("the voice is still Jessica", /\/v1\/text-to-speech\/cgSgspJ2msm6clMCkdW9\/stream/.test(calls[0]?.url ?? ""));

resetTts({
  fetch: stubFetch,
  getApiKey: () => FAKE_KEY,
  cacheDir,
  log,
  rateLimit: { max: 2, windowMs: 60_000 },
  now: () => 1_800_000_000_000,
});
const r1 = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Rate limit one." } });
const r2 = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Rate limit two." } });
const r3 = await app.inject({ method: "POST", url: "/voice/tts", remoteAddress: remote, headers: auth, payload: { text: "Rate limit three." } });
check("rate limit allows the first two requests", r1.statusCode === 200 && r2.statusCode === 200, { r1: r1.statusCode, r2: r2.statusCode });
check("rate limit returns 429 on the third request in the window", r3.statusCode === 429, r3.statusCode);

const allBodies = [noAuth.body, badBody.body, tooLong.body, missing.body, noKey.body, ok.body, hit.body, vendorFail.body, r1.body, r2.body, r3.body].join("\n");
const headerBlob = JSON.stringify([ok.headers, hit.headers, vendorFail.headers, noKey.headers]);
check("no response body or header contains the fake key or raw token", !leaked(allBodies) && !leaked(headerBlob) && !allBodies.includes(issued.token) && !headerBlob.includes(issued.token));
check("captured logs do not contain the fake key", !logs.some(leaked));

await app.close();
db.close();
rmSync(cacheDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
