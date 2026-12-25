/**
 * Offline-notes (courier) pending-serial feed. Notes are cut from v1 and
 * POST /serials is unauthenticated storage, so nothing here is served unless
 * `enabled` (server.ts: INDEXER_ENABLE_NOTES=1; off by default).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getPendingSerials, getSerial, insertPendingSerial, type DB } from "./db.js";

const serialSubmit = z.object({
  serial: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "serial must be bytes32 hex"),
  // A spend transcript is a few KB.
  payload: z.string().min(1).max(32_768),
});

export function registerSerialRoutes(app: FastifyInstance, deps: { db: DB; enabled: boolean; now: () => number }): void {
  if (!deps.enabled) return;
  const { db, now } = deps;

  app.get("/serials/pending", async () => ({ pending: getPendingSerials(db) }));

  app.get("/serials/:serial", async (req, reply) => {
    const serial = (req.params as { serial: string }).serial.toLowerCase();
    if (!/^0x[0-9a-fA-F]{64}$/.test(serial)) {
      return reply.code(400).send({ error: "serial must be bytes32 hex" });
    }
    const row = getSerial(db, serial);
    if (!row) return { serial, status: "unknown" as const };
    return row;
  });

  app.post("/serials", async (req, reply) => {
    const parsed = serialSubmit.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const serial = parsed.data.serial.toLowerCase();
    const existing = getSerial(db, serial);
    if (existing && existing.status === "spent") {
      return reply.code(409).send({ error: "serial already settled on-chain", serial, status: existing });
    }
    insertPendingSerial(db, serial, parsed.data.payload, now());
    return reply.code(201).send({ serial, status: "pending" });
  });
}
