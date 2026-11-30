// Device bearer auth + bind hosts. Loopback stays open; non-loopback requires a valid token. Hashes only; never logs the secret.
// Runs on a BRAIN_DB copy.
import "dotenv/config";
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

const A = await import("./device-auth.js");
check("loopback addresses skip auth", A.isLoopbackAddress("127.0.0.1") && A.isLoopbackAddress("::1") && A.isLoopbackAddress("::ffff:127.0.0.1") && !A.isLoopbackAddress("100.64.1.2"));
check("parseBindHosts defaults to 127.0.0.1", JSON.stringify(A.parseBindHosts(undefined)) === JSON.stringify(["127.0.0.1"]));
check("parseBindHosts unique list", JSON.stringify(A.parseBindHosts("127.0.0.1,100.64.1.2,127.0.0.1")) === JSON.stringify(["127.0.0.1", "100.64.1.2"]));

const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const ideasBefore = db.prepare(`SELECT count(*) FROM ideas`).pluck().get();
const tablesBefore = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name != 'device_tokens' ORDER BY name`).all() as { name: string }[]).map(r => r.name).join(",");
A.ensureDeviceTokenTables(db); A.ensureDeviceTokenTables(db);
const tablesAfter = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name != 'device_tokens' ORDER BY name`).all() as { name: string }[]).map(r => r.name).join(",");
check("device_tokens created iff missing; other tables unchanged", tablesBefore === tablesAfter && !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='device_tokens'`).get());

const store = A.createDeviceTokenStore(db);
const issued = store.issue("s25-test");
check("issued token is stored as a sha256 hash, not plaintext", store.findActiveHash(A.hashDeviceToken(issued.token))?.name === "s25-test"
  && !JSON.stringify(db.prepare(`SELECT * FROM device_tokens`).all()).includes(issued.token)
  && issued.token_hash === A.hashDeviceToken(issued.token));

const loop = A.checkDeviceAuth("127.0.0.1", undefined, store);
check("loopback without a token is allowed", loop.ok && loop.ok && (loop as any).loopback === true);
const remoteNo = A.checkDeviceAuth("100.64.1.2", undefined, store);
check("non-loopback without a token is 401", !remoteNo.ok && !remoteNo.ok && (remoteNo as any).code === 401);
const remoteBad = A.checkDeviceAuth("100.64.1.2", "Bearer not-a-real-token", store);
check("non-loopback with a bad token is 401", !remoteBad.ok);
const remoteOk = A.checkDeviceAuth("100.64.1.2", `Bearer ${issued.token}`, store);
check("non-loopback with the issued token is allowed", remoteOk.ok && (remoteOk as any).device === "s25-test");
const envHash = A.hashDeviceToken("env-token-for-test-only");
const envOk = A.checkDeviceAuth("100.64.1.2", "Bearer env-token-for-test-only", store, [envHash]);
check("env hash list is also accepted", envOk.ok);

const S = await import("./security.js");
process.env.SECOND_BRAIN_ALLOWED_ORIGINS = "http://100.64.1.2:3333";
check("allowedOrigins includes the tailnet origin plus localhost", S.allowedOrigins().includes("http://100.64.1.2:3333") && S.allowedOrigins().includes("http://127.0.0.1:3333"));
delete process.env.SECOND_BRAIN_ALLOWED_ORIGINS;

const { app } = await import("./server.js"); await app.ready();
const h = await app.inject({ method: "GET", url: "/health" });
check("inject (loopback) GET /health 200 without a token", h.statusCode === 200, h.statusCode);
const r401 = await app.inject({ method: "GET", url: "/health", remoteAddress: "100.64.1.2" });
check("inject (tailnet IP) GET /health 401 without a token", r401.statusCode === 401, r401.statusCode);
const r200 = await app.inject({ method: "GET", url: "/health", remoteAddress: "100.64.1.2", headers: { authorization: `Bearer ${issued.token}` } });
check("inject (tailnet IP) GET /health 200 with the token", r200.statusCode === 200, r200.statusCode);
const body = String(r200.body) + String(r401.body);
check("responses do not include the raw token", !body.includes(issued.token));
check("ideas table unchanged", db.prepare(`SELECT count(*) FROM ideas`).pluck().get() === ideasBefore);

const { checkRequest, allowedOrigins } = S;
check("CSRF still refuses a foreign origin", !checkRequest("POST", { origin: "http://evil.example" }, allowedOrigins()).ok);
check("CSRF still allows localhost origin", checkRequest("POST", { origin: "http://127.0.0.1:3333" }, allowedOrigins()).ok);

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
