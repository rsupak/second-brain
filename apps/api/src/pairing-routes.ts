import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { z } from "zod";
import QRCode from "qrcode";
import { isLoopbackAddress, createDeviceTokenStore } from "./device-auth.js";
import { createPairingStore, createPairLockout, publicBaseUrl } from "./pairing.js";

const CompleteBody = z.object({
  code: z.string().min(1).max(200),
  name: z.string().min(1).max(80),
});

export async function pairingRoutes(app: FastifyInstance, opts: { db: Database.Database; now?: () => number }) {
  const now = opts.now ?? (() => Date.now());
  const store = createPairingStore(opts.db, now);
  const tokens = createDeviceTokenStore(opts.db, now);
  const lock = createPairLockout({ now });

  app.post("/pair/start", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isLoopbackAddress(request.ip)) {
      return reply.code(403).send({ error: "Pairing can only be started from this Mac." });
    }
    const { code, expiresAt } = store.start();
    const url = publicBaseUrl();
    const payload = JSON.stringify({ url, code });
    const qrDataUrl = await QRCode.toDataURL(payload, { margin: 4, width: 512, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } });
    return { url, code, expiresAt, expiresInMs: Math.max(0, expiresAt - now()), qrDataUrl };
  });

  app.post("/pair/complete", async (request: FastifyRequest, reply: FastifyReply) => {
    if (lock.blocked(request.ip)) {
      return reply.code(429).send({ error: "Too many failed pairing attempts. Try again later." });
    }
    const parsed = CompleteBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Expected JSON { code, name }" });
    const result = store.complete(parsed.data.code, parsed.data.name.trim(), tokens);
    if (!result.ok) {
      lock.fail(request.ip);
      return reply.code(401).send({ error: "Invalid or expired pairing code" });
    }
    lock.clear(request.ip);
    return { token: result.token, name: result.name, url: publicBaseUrl() };
  });
}
