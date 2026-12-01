// Small ElevenLabs TTS client. The API key is read at call time and is never logged or included in thrown errors.
export const DEFAULT_VOICE_ID = "cgSgspJ2msm6clMCkdW9"; // Jessica
/** Phone voice default: Flash is ElevenLabs' lowest-latency model. eleven_v4 stays available via PHONE_TTS_MODEL or ELEVENLABS_MODEL. */
export const DEFAULT_MODEL_ID = "eleven_flash_v2_5";
export const FALLBACK_MODELS = ["eleven_multilingual_v2", "eleven_turbo_v2_5"] as const;
export const DEFAULT_OUTPUT_FORMAT = "mp3_44100_128";
export const TTS_URL_BASE = "https://api.elevenlabs.io/v1/text-to-speech";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ElevenLabsClientOptions = {
  fetch?: FetchLike;
  getApiKey?: () => string | undefined;
  voiceId?: string;
  modelId?: string;
  outputFormat?: string;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

export class TtsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsConfigError";
  }
}

export class TtsVendorError extends Error {
  readonly status: number;
  readonly modelId: string;
  constructor(status: number, message: string, modelId: string) {
    super(message);
    this.name = "TtsVendorError";
    this.status = status;
    this.modelId = modelId;
  }
}

const MODEL_REJECT = /model(_id)?|invalid model|unknown model|does not exist|not (found|supported|available)|unrecognized model/i;

export function redactSecrets(text: string, key?: string): string {
  let out = text;
  if (key && key.length > 0) out = out.split(key).join("[redacted]");
  out = out.replace(/xi-api-key\s*[:=]\s*["']?[^"'\s,]+/gi, "xi-api-key=[redacted]");
  out = out.replace(/ELEVENLABS_API_KEY\s*[:=]\s*["']?[^"'\s,]+/gi, "ELEVENLABS_API_KEY=[redacted]");
  return out;
}

function readKey(getApiKey?: () => string | undefined): string | undefined {
  const k = (getApiKey ?? (() => process.env.ELEVENLABS_API_KEY))()?.trim();
  return k || undefined;
}

function isModelRejection(status: number, body: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422) return false;
  return MODEL_REJECT.test(body);
}

export function createElevenLabsClient(opts: ElevenLabsClientOptions = {}) {
  const fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const voiceId = () => opts.voiceId ?? process.env.ELEVENLABS_VOICE_ID ?? DEFAULT_VOICE_ID;
  const preferredModel = () => opts.modelId ?? (process.env.PHONE_TTS_MODEL?.trim() || process.env.ELEVENLABS_MODEL?.trim() || DEFAULT_MODEL_ID);
  const outputFormat = () => opts.outputFormat ?? process.env.ELEVENLABS_OUTPUT_FORMAT ?? DEFAULT_OUTPUT_FORMAT;

  async function request(apiKey: string, text: string, model: string): Promise<Response> {
    const url = `${TTS_URL_BASE}/${encodeURIComponent(voiceId())}/stream?output_format=${encodeURIComponent(outputFormat())}`;
    return fetchFn(url, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "content-type": "application/json",
        accept: outputFormat().startsWith("pcm") ? "audio/pcm" : "audio/mpeg",
      },
      body: JSON.stringify({ text, model_id: model }),
    });
  }

  async function tryModel(apiKey: string, text: string, model: string): Promise<{ ok: true; audio: Buffer } | { ok: false; status: number; body: string }> {
    const res = await request(apiKey, text, model);
    const buf = Buffer.from(await res.arrayBuffer());
    if (res.ok) return { ok: true, audio: buf };
    const body = redactSecrets(buf.toString("utf8"), apiKey);
    return { ok: false, status: res.status, body };
  }

  return {
    voiceId,
    preferredModel,
    async speak(text: string): Promise<{ audio: Buffer; model: string }> {
      const apiKey = readKey(opts.getApiKey);
      if (!apiKey) throw new TtsConfigError("ElevenLabs API key is not configured");
      const preferred = preferredModel();
      const models = [preferred, ...FALLBACK_MODELS.filter((m) => m !== preferred)];
      let lastReject: { status: number; body: string; model: string } | undefined;
      for (const model of models) {
        const result = await tryModel(apiKey, text, model);
        if (result.ok) {
          opts.log?.("tts model used", { model, fallback: model !== preferred });
          return { audio: result.audio, model };
        }
        if (isModelRejection(result.status, result.body) && model !== models[models.length - 1]) {
          lastReject = { status: result.status, body: result.body, model };
          opts.log?.("tts model rejected, trying fallback", { model, status: result.status });
          continue;
        }
        throw new TtsVendorError(result.status, vendorMessage(result.status, result.body), model);
      }
      throw new TtsVendorError(lastReject?.status ?? 502, "Text-to-speech failed", preferred);
    },
    /** Like speak(), but returns the vendor's audio stream as soon as its headers say OK (same model fallback). */
    async speakStream(text: string): Promise<{ stream: ReadableStream<Uint8Array>; model: string }> {
      const apiKey = readKey(opts.getApiKey);
      if (!apiKey) throw new TtsConfigError("ElevenLabs API key is not configured");
      const preferred = preferredModel();
      const models = [preferred, ...FALLBACK_MODELS.filter((m) => m !== preferred)];
      let lastReject: { status: number } | undefined;
      for (const model of models) {
        const res = await request(apiKey, text, model);
        if (res.ok && res.body) {
          opts.log?.("tts model used", { model, fallback: model !== preferred, streamed: true });
          return { stream: res.body, model };
        }
        const body = redactSecrets(Buffer.from(await res.arrayBuffer()).toString("utf8"), apiKey);
        if (isModelRejection(res.status, body) && model !== models[models.length - 1]) {
          lastReject = { status: res.status };
          opts.log?.("tts model rejected, trying fallback", { model, status: res.status });
          continue;
        }
        throw new TtsVendorError(res.status, vendorMessage(res.status, body), model);
      }
      throw new TtsVendorError(lastReject?.status ?? 502, "Text-to-speech failed", preferred);
    },
  };
}

function vendorMessage(status: number, body: string): string {
  if (status === 401 || status === 403) return "The voice service rejected the request";
  if (status === 429) return "The voice service is rate-limiting requests";
  const clipped = body.replace(/\s+/g, " ").trim().slice(0, 200);
  if (clipped && !/xi-api-key|sk_|ELEVENLABS/i.test(clipped)) {
    return `The voice service failed (${status})`;
  }
  return `The voice service failed (${status})`;
}
