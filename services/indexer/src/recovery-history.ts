/**
 * GET /recovery/history/:addr: has this account EVER set or cleared a
 * recoverer (RecoveryModule.RecovererSet)? The app opts a new member in by
 * itself only when the answer is a definite no; recovererOf == 0 alone cannot
 * tell "never chose" from "turned it off". Public chain data, no session.
 *
 *   known      the index holds this module's full history up to completeTo
 *   clearedByLeave  tx hash when the LATEST change cleared the recoverer as
 *              part of MemberRegistry.leave (RecovererSet(0) and MemberLeft in
 *              one tx), else null: an opt-out the member made stays theirs
 *   completeTo last block the answer covers (the reorg window is rewritten
 *              every poll, so it is excluded): the caller reads the logs after
 *              it from the RPC
 */
import type { FastifyInstance } from "fastify";
import { getLastBlock, type DB } from "./db.js";

const ZERO = "0x0000000000000000000000000000000000000000";

export function registerRecoveryHistory(
  app: FastifyInstance,
  deps: { db: DB; module: string; startBlock: bigint; reorgDepth: bigint },
): void {
  const { db } = deps;
  app.get("/recovery/history/:addr", async (req, reply) => {
    const addr = (req.params as { addr: string }).addr.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr)) return reply.code(400).send({ error: "expected a 20-byte hex address" });
    const module = (deps.module ?? ZERO).toLowerCase();
    const ever = !!db
      .prepare(
        `SELECT 1 FROM events WHERE contract = 'recoveryModule' AND event = 'RecovererSet'
         AND lower(json_extract(args, '$.account')) = ? LIMIT 1`,
      )
      .get(addr);
    // A clear by leave() carries MemberLeft in the same tx; setRecoverer(0)
    // does not. An earlier opt-out followed by a leave emits no new RecovererSet.
    const last = db
      .prepare(
        `SELECT tx_hash AS tx, lower(json_extract(args, '$.sarraf')) AS sarraf FROM events
         WHERE contract = 'recoveryModule' AND event = 'RecovererSet' AND lower(json_extract(args, '$.account')) = ?
         ORDER BY block_number DESC, log_index DESC LIMIT 1`,
      )
      .get(addr) as { tx: string; sarraf: string } | undefined;
    const clearedByLeave =
      last?.sarraf === ZERO &&
      db
        .prepare(
          `SELECT 1 FROM events WHERE contract = 'memberRegistry' AND event = 'MemberLeft' AND tx_hash = ?
           AND lower(json_extract(args, '$.member')) = ? LIMIT 1`,
        )
        .get(last.tx, addr)
        ? last.tx
        : null;
    const row = db.prepare("SELECT value FROM meta WHERE key = 'sources'").get() as { value: string } | undefined;
    const known = module !== ZERO && !!row && (JSON.parse(row.value) as string[]).includes(`recoveryModule:${module}`);
    const completeTo = getLastBlock(db, deps.startBlock) - deps.reorgDepth - 1n;
    return { module, known, ever, clearedByLeave, completeTo: (completeTo > 0n ? completeTo : 0n).toString() };
  });
}
