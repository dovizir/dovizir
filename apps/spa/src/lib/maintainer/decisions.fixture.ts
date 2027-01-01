/** Decisions as the server sends them, one or more of every kind. For tests and previews only. */
import { decisionId, type MaintainerDecision, type MaintainerDecisionKind } from "@dovizir/sdk";

export const NOW = 1_798_800_000;
const H = 3_600;
const D = 86_400;
export const SARRAF = "0x1111111111111111111111111111111111111111";
export const SHOP = "0x2222222222222222222222222222222222222222";

export function decision(kind: MaintainerDecisionKind, subject: `0x${string}` | null, ref: string, rest: Partial<MaintainerDecision> = {}): MaintainerDecision {
  return {
    id: decisionId(kind, subject, ref), kind, subject, ref, urgency: "routine", facts: {}, evidence: [], recommendation: null,
    openedAt: NOW - D, dueAt: null, acknowledgedAt: null, closedAt: null, ...rest,
  };
}

const found = (check: string, verdict: "ok" | "problem" | "unknown", text: string, url?: string) => ({ check, verdict, found: text, url, checkedAt: NOW - 2 * H });

export const DECISIONS: MaintainerDecision[] = [
  decision("business-check", SARRAF, "", {
    facts: { backing: "62500000000", average: "51000000000", minimum: "50000000000", name: "صرافی بهار" },
    recommendation: "look",
    evidence: [
      found("website-live", "ok", "The website answers today. Title: “صرافی بهار | نرخ ارز”.", "https://bahar.example/"),
      found("price-history", "ok", "Prices found in the archive on 11 dates across the last year.", "https://web.archive.org/web/2026*/bahar.example"),
      found("telegram-history", "problem", "The channel's first posts are less than a year old. <b>not bold</b>", "https://t.me/s/bahar_example"),
      found("account-shown", "unknown", "Nothing found connects this Dovizir account with these pages.", "javascript:alert(1)"),
    ],
  }),
  decision("business-recheck", SARRAF, "", { facts: { approvedAt: String(NOW - 370 * D), name: "Arya Exchange" }, openedAt: NOW - 5 * D }),
  decision("business-recheck", SHOP, "details-3", { facts: { approvedAt: String(NOW - 40 * D), changedAt: String(NOW - 2 * D), deleted: "0", name: "Mehr Exchange" }, openedAt: NOW - 2 * D }),
  decision("order-appeal", SHOP, "41", {
    urgency: "urgent", dueAt: NOW + 30 * H,
    facts: { stage: "appealed", amount: "320000000", toBuyer: "120000000", sarraf: SARRAF },
  }),
  decision("cost-claim", null, "3", { facts: { state: "payable", amount: "1500000000", paid: "0", payable: "1500000000" } }),
  decision("cost-claim", null, "4", { facts: { state: "voted-down", amount: "900000000", paid: "0", payable: "0" } }),
  decision("gas-low", SARRAF, "paymaster", { urgency: "urgent", facts: { balance: "18000000000000000000", minimum: "100000000000000000000", burnPerDay: "9000000000000000000" } }),
  decision("gas-low", SHOP, "executor", { facts: { balance: "3500000000000000000", minimum: "20000000000000000000", burnPerDay: "0" } }),
  decision("suspicious", SARRAF, "redeem-burst", { urgency: "urgent", openedAt: NOW - 600, facts: { amount: "48000000000", sharePct: "61", holders: "37", windowS: "3600", name: "صرافی بهار" } }),
  decision("suspicious", null, "sponsored-gas", { urgency: "urgent", openedAt: NOW - 500, acknowledgedAt: NOW - 100, facts: { wei: "6500000000000000000", usualWeiPerHour: "400000000000000000", operations: "90", accounts: "3", windowS: "3600" } }),
  decision("health", null, "bundler", { urgency: "urgent", openedAt: NOW - 400, facts: { since: String(NOW - 600) } }),
];
