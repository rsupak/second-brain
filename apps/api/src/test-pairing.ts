// QR pairing: expiry, single use, loopback-only start, lockout, hash-only storage, no secrets in logs/error bodies.
// Runs on a BRAIN_DB copy.
import "dotenv/config";
import { realpathSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
mkdirSync("/tmp", { recursive: true });
const logPath = "/tmp/pair-test-logs.txt";
writeFileSync(logPath, "");
const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
const capture = (args: unknown[]) => {
  const line = args.map(a => { try { return typeof a === "string" ? a : JSON.stringify(a); } catch { return String(a); } }).join(" ");
  writeFileSync(logPath, line + "\n", { flag: "a" });
};
console.log = (...a: unknown[]) => { capture(a); orig.log(...(a as [])); };
console.warn = (...a: unknown[]) => { capture(a); };
console.error = (...a: unknown[]) => { capture(a); orig.error(...(a as [])); };
console.info = (...a: unknown[]) => { capture(a); };

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: string | number) => { ok ? pass++ : fail++; orig.log(`${ok ? "PASS" : "FAIL"}  ${n}${d === undefined ? "" : " " + d}`); };

const P = await import("./pairing.js");
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const ideasBefore = db.prepare(`SELECT count(*) FROM ideas`).pluck().get();
const tokensBefore = db.prepare(`SELECT count(*) FROM device_tokens`).pluck().get() as number;
const s25Before = db.prepare(`SELECT token_hash FROM device_tokens WHERE name = 's25' AND revoked_at IS NULL`).pluck().get() as string | undefined;

let t = 1_000_000;
const store = P.createPairingStore(db, () => t);
P.ensurePairingTables(db);
P.ensurePairingTables(db);
const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('pairing_codes') ORDER BY name`).all() as { name: string }[]).map(r => r.name);
check("ensurePairingTables is idempotent and additive", tables.includes("device_tokens") && tables.includes("ideas"));

const { createDeviceTokenStore } = await import("./device-auth.js");
const tokens = createDeviceTokenStore(db, () => t);
const started = store.start();
const rows = db.prepare(`SELECT * FROM pairing_codes`).all() as Record<string, unknown>[];
const blob = JSON.stringify(rows);
check("pairing code is stored only as a hash, not plaintext", blob.includes(P.hashPairingCode(started.code)) && !blob.includes(started.code));
check("publicBaseUrl uses the tailnet bind address", P.publicBaseUrl("127.0.0.1,100.68.244.26", "3333") === "http://100.68.244.26:3333");
check("random pairing codes are 8 unambiguous chars", P.randomPairingCode().length === 8 && /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(P.randomPairingCode()));
check("normalizePairingCode uppercases and strips spaces", P.normalizePairingCode(" ab-cd_ef ") === "ABCDEF" && P.hashPairingCode("ab cd") === P.hashPairingCode("ABCD"));


t = 1_000_000 + P.PAIR_TTL_MS + 1;
const expired = store.complete(started.code, "s25-expired", tokens);
check("expired code is rejected", expired.ok === false);
check("expired complete did not issue a device token", (db.prepare(`SELECT count(*) FROM device_tokens`).pluck().get() as number) === tokensBefore);

t = 2_000_000;
const fresh = store.start();
const first = store.complete(fresh.code, "phone-a", tokens);
check("first complete issues a token", first.ok === true);
const token = first.ok ? first.token : "";
const again = store.complete(fresh.code, "phone-a", tokens);
check("pairing code is single use", again.ok === false);
const tokenRows = JSON.stringify(db.prepare(`SELECT * FROM device_tokens`).all());
check("raw issued token is not in device_tokens", !tokenRows.includes(token) && token.length > 20);

const { app } = await import("./server.js"); await app.ready();

process.env.SECOND_BRAIN_BIND = "127.0.0.1,100.68.244.26";
const startLoop = await app.inject({ method: "POST", url: "/pair/start", remoteAddress: "127.0.0.1" });
check("POST /pair/start from loopback is 200", startLoop.statusCode === 200, startLoop.statusCode);
const startBody = startLoop.json() as { url?: string; code?: string; expiresAt?: number; qrDataUrl?: string };
check("start returns url, code, expiry, and a local QR data URL",
  startBody.url === "http://100.68.244.26:3333" && typeof startBody.code === "string" && startBody.code.length === 8
  && typeof startBody.expiresAt === "number" && typeof startBody.qrDataUrl === "string" && startBody.qrDataUrl.startsWith("data:image/png;base64,"));
const pairCode = startBody.code || "";

const startRemote = await app.inject({ method: "POST", url: "/pair/start", remoteAddress: "100.112.79.45" });
check("POST /pair/start from the tailnet without a token is 401", startRemote.statusCode === 401, startRemote.statusCode);
const startRemoteAuth = await app.inject({ method: "POST", url: "/pair/start", remoteAddress: "100.112.79.45", headers: { authorization: "Bearer " + token } });
check("POST /pair/start from the tailnet with a token is 403", startRemoteAuth.statusCode === 403, startRemoteAuth.statusCode);

const complete = await app.inject({
  method: "POST", url: "/pair/complete", remoteAddress: "100.112.79.45",
  headers: { "content-type": "application/json" },
  payload: { code: pairCode, name: "s25-qr" },
});
check("POST /pair/complete over the tailnet without a bearer token is 200", complete.statusCode === 200, complete.statusCode);
const issued = complete.json() as { token?: string; name?: string; url?: string };
check("complete returns the raw token once", typeof issued.token === "string" && (issued.token?.length ?? 0) > 20 && issued.name === "s25-qr");
const replay = await app.inject({
  method: "POST", url: "/pair/complete", remoteAddress: "100.112.79.45",
  headers: { "content-type": "application/json" },
  payload: { code: pairCode, name: "s25-qr" },
});
check("reusing the burned code is 401", replay.statusCode === 401, replay.statusCode);
check("error body does not include the issued token", !JSON.stringify(replay.json()).includes(issued.token || "\0"));

// lockout from a different IP so the previous 401 doesn't interfere
const lockIp = "100.64.1.9";
let last = 0;
for (let i = 0; i < 5; i++) {
  const r = await app.inject({ method: "POST", url: "/pair/complete", remoteAddress: lockIp, headers: { "content-type": "application/json" }, payload: { code: "wrong-code", name: "x" } });
  last = r.statusCode;
}
check("five bad completes return 401", last === 401, last);
const locked = await app.inject({ method: "POST", url: "/pair/complete", remoteAddress: lockIp, headers: { "content-type": "application/json" }, payload: { code: "wrong-code", name: "x" } });
check("further failures are locked out (429)", locked.statusCode === 429, locked.statusCode);

// A valid new code from the locked IP should also be refused (lockout first)
const start2 = await app.inject({ method: "POST", url: "/pair/start", remoteAddress: "127.0.0.1" });
const code2 = (start2.json() as { code?: string }).code || "";
const lockedValid = await app.inject({ method: "POST", url: "/pair/complete", remoteAddress: lockIp, headers: { "content-type": "application/json" }, payload: { code: code2, name: "locked" } });
check("lockout rejects even a valid code without burning it", lockedValid.statusCode === 429, lockedValid.statusCode);
const otherIp = await app.inject({ method: "POST", url: "/pair/complete", remoteAddress: "100.64.1.10", headers: { "content-type": "application/json" }, payload: { code: code2, name: "other" } });
check("a different IP can still use the unburned code", otherIp.statusCode === 200, otherIp.statusCode);

const health = await app.inject({ method: "GET", url: "/health", remoteAddress: "127.0.0.1" });
check("GET /health on loopback is 200", health.statusCode === 200, health.statusCode);

const s25After = db.prepare(`SELECT token_hash FROM device_tokens WHERE name = 's25' AND revoked_at IS NULL`).pluck().get() as string | undefined;
check("existing s25 token hash is unchanged", s25Before === s25After && !!s25Before);
check("ideas table unchanged", db.prepare(`SELECT count(*) FROM ideas`).pluck().get() === ideasBefore);

const src = (await import("node:fs")).readFileSync(new URL("./pairing.ts", import.meta.url), "utf8")
  + (await import("node:fs")).readFileSync(new URL("./pairing-routes.ts", import.meta.url), "utf8");
check("pairing sources never log the code or token", !/log\.(info|warn|error|debug)\([^;]*(code|token)/i.test(src));

const captured = (await import("node:fs")).readFileSync(logPath, "utf8");
check("captured logs do not contain the issued complete token", !issued.token || !captured.includes(issued.token));
check("captured logs do not contain the pairing code", !pairCode || !captured.includes(pairCode));

const js = (await app.inject({ method: "GET", url: "/dashboard/app.js" })).body as string;
check("command center routes to commandCenterPage", js.includes('else if (h === "#/command") await commandCenterPage();'));
check("Pair a phone is loopback-only in the UI", js.includes("Pair a phone") && js.includes("isLoopbackPage") && !/innerHTML|outerHTML|insertAdjacentHTML|eval\(/.test(js.split("isLoopbackPage")[1]?.slice(0, 2000) || "eval("));

await app.close(); db.close();
orig.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
