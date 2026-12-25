/**
 * Every threshold the /admin Operations tab colours by, in one place.
 * ops/prod/health.mjs alerts on its own env-configured limits (README §3);
 * keep the "critical" values here at or above those so the screen is never
 * calmer than the pager.
 */
export const OPS_THRESHOLDS = {
  /** Poll interval of GET /admin/ops. */
  pollMs: 30_000,
  recovery: {
    /** Any pending recovery is at least "warn"; under this many hours left it is critical. */
    criticalHoursLeft: 24,
  },
  paymaster: {
    /** Days of burn the EntryPoint deposit still covers. health.mjs: MIN_PAYMASTER_DAYS = 7. */
    warnDays: 14,
    criticalDays: 7,
  },
  /** Native-coin (CELO) balances of the bundler's hot wallets. health.mjs: MIN_EXECUTOR 20 / MIN_UTILITY 5. */
  wallets: {
    executor: { warn: 40, critical: 20 },
    utility: { warn: 10, critical: 5 },
  },
  payouts: {
    /** A pending payout is "warn"; this close to executable it is critical. */
    criticalHoursLeft: 24,
  },
  protocol: {
    /** Outstanding / cap, basis points. */
    warnUtilisationBps: 8_000,
    criticalUtilisationBps: 9_500,
  },
  indexer: {
    /** Blocks behind the chain head. health.mjs: MAX_LAG = 50. */
    warnLag: 20,
    criticalLag: 50,
  },
} as const;
