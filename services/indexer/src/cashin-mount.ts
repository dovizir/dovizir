/** The one switch for shop cash-in: without FEATURE_SHOP_CASH_IN nothing is created or served. */
import type { FastifyInstance } from "fastify";
import { featureOn, loadLimits } from "./cashin.js";
import { registerCashInRoutes, type CashInDeps } from "./cashin-routes.js";

export function mountCashIn(
  app: FastifyInstance,
  env: Record<string, string | undefined>,
  deps: Omit<CashInDeps, "limits">,
): { reconcile: () => void } | undefined {
  if (!featureOn(env.FEATURE_SHOP_CASH_IN)) return undefined;
  console.log("[indexer] FEATURE_SHOP_CASH_IN is on");
  return registerCashInRoutes(app, { ...deps, limits: loadLimits(env) });
}
