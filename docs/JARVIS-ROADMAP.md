# Second Brain → "JARVIS" roadmap

Status: **M0 and M1 built** (2026-11-01). M2–M6 are planned only. Constraints for every milestone: local-only (no Docker/Redis/cloud), reuse the existing Fastify + SQLite + launchd + Ollama architecture, back up first, additive idempotent migrations only, tests on a DB copy, small commits, tutor mode stays intact, the device never speaks during tests, VOICE_TOKEN never printed or exposed.

## Decisions from Richard (2026-11-01)

| Topic | Decision | Milestone |
|---|---|---|
| Wake word | **"Hey Bailey"** (custom firmware wake word, later) | M3 |
| Morning briefing | **7:00 AM America/Chicago** | M4 |
| Memory | Saved **only when he says "remember…"**; a never-keep list will be defined later | M2 |
| Persona | Name **Bailey**, tone of an **Irish woman** (personality prompt + Irish-accented local voice) | M3 |
| Mac actions | Not defined yet; no allowlist until he defines one | M5 |
| Home gear | None available yet | M6 |
| Irish voice | **A/B listening approved** (2026-11-01): samples in `~/Projects/voice-tools/samples/irish/` (vctk p283, p288, p295, p340, p266, p313, p238, p261, p293, p351 + lessac); choice pending | M3 |
| Briefing delivery | **Spoken on the AIPI: yes** (plus dashboard) | M4 |

## M0 – Hardening (done)
- Per-stage voice timing log line: `timing listen= audio= stt= brain= think= first_audio= tts= total= intent=` (`apps/api/src/voice/voice-server.ts`).
- `logs/voice-status.json` (secret-free; masked device id; allowlisted firmware fields) with device hello/features, OTA firmware version, wake word seen, listen modes, aborts, MCP tool list, last 30 timings.
- Read-only MCP discovery: on `hello.features.mcp`, the server sends `initialize` + `tools/list` only (never `tools/call`). Disable with `VOICE_MCP_DISCOVERY=0`.
- Log rotation: `logs/*.log` > 5 MB rotate to `.1`…`.5` (copytruncate; launchd keeps writing in append mode), every 15 min from the worker; manual `scripts/brain-services.sh rotate`. Tunable `LOG_MAX_BYTES`, `LOG_KEEP`.

### RAM per component (measured 2026-11-01, 16 GB M2)
| Component | Resident |
|---|---|
| gemma4:e4b-it-qat (when loaded; Metal) | ~6.1 GB model file, more with context |
| qwen3:4b (only if used) | ~2.5 GB |
| qwen3-embedding:0.6b (when loaded) | ~0.6 GB |
| whisper-server small.en q5_1 | ~270 MB |
| piper lessac-medium | ~10 MB (python worker) |
| node services (api, voice, worker, evaluate, research, deepdive) | ~25–60 MB each, api ~150 MB |
| Swap in use at measurement | ~1.2 GB of 2 GB |
Rule: only one large model resident at a time (the inference lock already serialises calls); never run gemma4 and qwen3:4b together.

### Baseline voice timings (simulated device against a test instance on a DB copy, 2026-11-01)
| Turn | STT | Brain | First audio | Total |
|---|---|---|---|---|
| Idea capture | 0.43–0.45 s | 0.02 s | 0.51–0.54 s | 5.7–6.0 s (speaking) |
| General question, model warm | 0.36–0.67 s | 3.3–3.9 s | 3.9–4.7 s | 4.0–7.3 s |
| General question, cold model load | 0.63 s | 20.0 s | 21.0 s | 23.6 s |
First audio waits for the whole LLM reply today (no streaming); that is the main M3 target.

## M1 – Live status dashboard (done)
`http://127.0.0.1:3333/#/status` (localhost only), polling `GET /system/status` every 5 s. Shows launchd services, memory + swap + RSS per component, Ollama loaded/installed models, voice service + AIPI device (online, last heard, firmware, hello features, wake word, aborts, MCP tools), voice timings with medians, jobs/queues, inference lock, failures, deep dives, recent voice turns, tutor sessions, log sizes. Read-only (GET only), text nodes only, no env/args/tokens/Wi-Fi/IP/MAC. Test: `test-system-status.ts`.

## M2 – Memory across everything (4–6 days)
Explicit memory: "Bailey, remember …" (voice, web chat, tutor) stores a fact with source/session; "what do you remember about …" and "forget …". Additive `profile_memories` table + embeddings (reuse `embeddings.ts`); retrieval injected into grounding for voice/web/tutor. Dashboard list to review/edit/delete. Nothing is saved without "remember". Later: never-keep list (Richard to define) enforced before save. Risk: wrong recall → always cite "you told me on <date>".

## M3 – Natural voice + Bailey persona (1–2 weeks)
- Streaming: LLM streams → sentence splitter → Piper per sentence; target first audio ≤ 2 s warm (today ~4 s), keep gemma4 warm (`keep_alive`) during waking hours; consider a 1–2B model for chit-chat only.
- Barge-in: device `abort` already stops TTS in < 100 ms (tested). Talking over Bailey needs device AEC (`realtime` listen mode); check what the AIPI sends (dashboard "listen modes seen").
- Wake word "Hey Bailey": custom wake word via ESP-SR **MultiNet** (ESP32-S3 + PSRAM) — firmware rebuild of xiaozhi with `WAKE_WORD_TYPE` = custom/MultiNet and the phrase (or packed in `assets.bin`), threshold tuning. Keep a backup of the current 2.5.3 image (`~/Projects/aipi-backups`) and a serial reflash path. WakeNet's prebuilt words do not include "Hey Bailey".
- Personality prompt: Bailey, warm Irish woman, brief, light humour, honest about uncertainty; tutor mode keeps its own teaching prompt plus the persona voice.
- Irish voice options (local Piper; no official en_IE Piper voice exists):
  1. **en_GB-vctk-medium** (77 MB, multi-speaker, 22.05 kHz) — Irish female speakers: **p283 (Cork)**, **p288 (Dublin)**, **p295 (Dublin)**, **p340 (Dublin)**, **p266 (Athlone)**, p313 (County Down); Northern Irish female: p238, p261, p293 (Belfast), p351 (Derry). Select with Piper `speaker` id (from the model's `speaker_id_map`). Best first trial: p283, p288, p295, p340.
  2. en_GB voices (alba = Scottish, jenny_dioco, southern_english_female, cori) — British, not Irish; fallback only.
  3. Fine-tune a Piper voice on an Irish female dataset (hours of GPU-ish work on the M2; later, optional).
  Needs: `piper_worker.py` speaker-id support + resampling 22.05→16 kHz; A/B listening by Richard (on the Mac speakers, not the device, unless he asks).

## M4 – Proactive briefings (3–5 days)
07:00 America/Chicago morning briefing: overnight research/deep dives, new findings, reminders, system health (from M1). Always on the dashboard; spoken on the AIPI only if he opts in (and via the existing admin `/admin/say` path when the device is awake). Also voice reminders ("remind me at…").

## M5 – Mac actions by voice (1–2 weeks, after Richard defines the allowlist)
Safety model: named, typed tools only (no arbitrary shell by default); tiers: read-only = run; state-changing = spoken read-back + "yes"; destructive/external = dashboard-only; append-only audit log shown on the status page; global kill switch, off by default; localhost + VOICE_TOKEN only.

## M6 – Device control (2–3 weeks, when gear exists)
Heltec ESP32-S3 LoRa boards and Arduino Uno Q via serial/USB or HTTP bridge; home gear protocol TBD (HomeKit via Shortcuts, Matter, Zigbee, vendor LAN API). Same allowlist/confirmation/audit as M5. The xiaozhi MCP channel can also expose AIPI tools (volume etc.) — discovered in M0, never called without the M5 safety model.

## Firmware capability notes (xiaozhi-esp32 protocol docs; confirm on the dashboard when the AIPI connects)
- `hello.features.mcp: true` → device MCP server (tools/list, tools/call over `type:"mcp"`). `features.aec: true` only means **server-side** AEC was compiled in (`CONFIG_USE_SERVER_AEC`); its absence does not rule out device AEC.
- Listen modes: `auto`, `manual`, `realtime` (realtime requires AEC). Wake word sends `listen` `state:"detect"` with `text`; with `SEND_WAKE_WORD_DATA` ~2 s of wake audio is sent first.
- ESP32-S3 uses the AFE engine (AEC + VAD available); device AEC (`USE_DEVICE_AEC`) is off by default and board-dependent.
- Not yet confirmed live: the AIPI has not connected since 2026-10-20; the status page fills in its real hello/features/MCP tools on the next connection.

## Open questions
1. Which Irish voice from the A/B samples?
3. Mac action allowlist (when ready).
4. Home gear (when available).
5. Never-keep memory list.

## Decision log (2026-11-01)
- **Voice chosen:** Piper `en_GB-vctk-medium`, speaker **p288** (Dublin, female; speaker id 58). Live in the voice service since 2026-11-01 (commit 448c98a). Config: `PIPER_VOICE` / `PIPER_SPEAKER`; fallback = `PIPER_VOICE=~/Projects/voice-tools/voices/en_US-lessac-medium.onnx`. Output resampled 22.05 kHz -> 16 kHz mono for the device.
- **Briefings:** spoken on the AIPI at **7:00 AM America/Chicago** daily (also shown on the dashboard).
