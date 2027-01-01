/** The status data (lib/ops/status.ts) as sentences: which one, how serious, with what numbers. */
import { indexerLevel, paymasterLevel, recoveriesLevel, recoveryLevel, utilisationLevel, walletLevel, walletsLevel, worst, type Level, type OpsPayload } from "@/lib/ops/status";

export type HealthText =
  | "serverOk" | "serverBehind" | "serverUnknown"
  | "running" | "paused"
  | "reserveOk" | "reserveLow" | "reserveEmpty" | "reserveUnknown"
  | "sendersOk" | "sendersLow" | "sendersUnknown"
  | "recoveriesNone" | "recoveries"
  | "sarrafsOk" | "sarrafsLow" | "sarrafsFull"
  | "traffic";
export interface HealthLine { text: HealthText; level: Level; values: Record<string, number> }

export function healthLines(d: OpsPayload): HealthLine[] {
  const p = d.paymaster;
  const server = indexerLevel(d.indexer);
  const reserve = paymasterLevel(p);
  const senders = walletsLevel(d.wallets);
  const levels = d.wallets.map(walletLevel);
  const full = d.protocol.sarrafs.filter((s) => utilisationLevel(s.utilisationBps) !== "ok");
  const low = d.protocol.nearFloor.length;
  const lines: HealthLine[] = [
    { text: server === "unknown" ? "serverUnknown" : server === "ok" ? "serverOk" : "serverBehind", level: server, values: { n: d.indexer.lag ?? 0 } },
    d.protocol.pause.paused
      ? { text: "paused", level: "critical", values: { until: d.protocol.pause.pausedUntil } }
      : { text: "running", level: "ok", values: {} },
    {
      text: reserve === "unknown" ? "reserveUnknown" : p.deposit !== null && BigInt(p.deposit) === 0n ? "reserveEmpty" : reserve === "ok" ? "reserveOk" : "reserveLow",
      level: reserve,
      values: { days: Math.floor(p.daysLeft ?? 0) },
    },
    {
      text: senders === "ok" ? "sendersOk" : senders === "unknown" ? "sendersUnknown" : "sendersLow",
      level: senders,
      values: { n: levels.filter((l) => l === "warn" || l === "critical").length },
    },
    { text: d.recoveries.length ? "recoveries" : "recoveriesNone", level: recoveriesLevel(d.recoveries), values: { n: d.recoveries.length, urgent: d.recoveries.filter((r) => recoveryLevel(r) === "critical").length } },
  ];
  if (low || !full.length) lines.push({ text: low ? "sarrafsLow" : "sarrafsOk", level: low ? "warn" : "ok", values: { n: low } });
  if (full.length) lines.push({ text: "sarrafsFull", level: worst(...full.map((s) => utilisationLevel(s.utilisationBps))), values: { n: full.length } });
  lines.push({ text: "traffic", level: "ok", values: { n: p.d1.ops, failed: p.d1.failed } });
  return lines;
}

const ORDER: Record<Level, number> = { critical: 0, warn: 1, unknown: 2, ok: 3 };
/** Most serious first; the order above within one level. */
export const bySeverity = (ls: HealthLine[]): HealthLine[] => [...ls].sort((a, b) => ORDER[a.level] - ORDER[b.level]);
export const needAttention = (ls: HealthLine[]): number => ls.filter((l) => l.level !== "ok").length;
