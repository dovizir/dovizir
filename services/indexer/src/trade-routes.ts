/**
 * The trade surface server.ts mounts: the fiat ramp always, P2P escrow only
 * when explicitly enabled. P2P is CUT from v1 and its routes still trust an
 * unsigned `?as=` address (receipts, bank details, chat), so they are not
 * served unless `p2p: true` (server.ts: INDEXER_ENABLE_P2P=1, dev only).
 * The P2P store/schema stay: the sync loop and the SPA types import them.
 */
import type { FastifyInstance } from "fastify";
import { registerRampRoutes } from "./ramp-routes.js";
import { registerP2pRoutes } from "./p2p-routes.js";

export function registerTradeRoutes(
  app: FastifyInstance,
  deps: Parameters<typeof registerRampRoutes>[1] & { p2p?: boolean },
): ReturnType<typeof registerRampRoutes> {
  const { p2p, ...ramp } = deps;
  const out = registerRampRoutes(app, ramp);
  if (p2p === true) registerP2pRoutes(app, { db: deps.db });
  return out;
}
