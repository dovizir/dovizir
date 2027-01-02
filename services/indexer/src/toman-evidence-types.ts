/**
 * The evidence file of one disputed toman part, as the PDF prints it
 * (toman-evidence-pdf.ts renders it; toman-disputes.ts builds it from the
 * server's records and the escrow's own events). Every check result here was
 * computed against the escrow before rendering: the PDF only prints them.
 *
 * Privacy: no wallet address and no transaction hash. Parties and judges are
 * named (checked name, handle, or the sarraf's business name); the escrow is
 * named by its contract address, chain and deal number, which is enough for
 * anyone to read the same records on chain.
 */
import type { PartState } from "./toman-escrow-chain.js";

export type EvidenceRole = "customer" | "representative" | "sarraf";
export type EvidenceSide = "payer" | "confirmer";
/** 1 not received, 2 wrong amount, 3 wrong card, 4 receipt looks fake; 0 opened by itself: no answer in time. */
export type DisputeReason = 0 | 1 | 2 | 3 | 4;

export interface EvidenceParty {
  role: EvidenceRole;
  /** The part's side this party is on (the deal's sarraf may be neither). */
  side: EvidenceSide | null;
  /** The checked name (customers, representatives with one), else the sarraf's business name. */
  name: string | null;
  handle: string | null;
  /** Who checked the name, how and when (null: not checked). */
  checked: { by: string | null; method: "in-person" | "service" | "maintainer"; at: number } | null;
}

/** Who did a step, as the PDF names it. */
export interface StepActor {
  role: EvidenceRole | "judge" | "keeper" | "anyone";
  /** 1 or 2 for a judge. */
  slot?: 1 | 2;
  name: string | null;
}

export type StepKind =
  | "opened" //        the hawala went into the escrow
  | "assigned" //      a large sale's part given to a representative
  | "sent" //          marked as sent (receipt + tracking code)
  | "confirmed" //     the receiver said the toman arrived
  | "disputed" //      "there is a problem" (reason)
  | "received-by-silence" // the receiver did not answer in time: it counts as received
  | "auto-disputed" // no answer in time, and no receipt with its code to rely on
  | "evidence" //      evidence added (its fingerprint is in `ref`)
  | "judges-drawn"
  | "judge-refused"
  | "decided" //       a judge divided the part
  | "split" //         both sides signed the same split
  | "returned" //      the payer gave way: back to the owner
  | "undecided" //     both judges silent
  | "closed" //        paid out / divided (amounts in `amounts`)
  | "paid";

export interface EvidenceStep {
  at: number;
  block: number;
  kind: StepKind;
  by: StepActor;
  /** A fingerprint (bytes32 hex) the escrow recorded with this step, if any. */
  ref?: string;
  reason?: DisputeReason;
  /** For closed / decided / split: USDT base units (6 dp) to the payee and back to the owner. */
  amounts?: { toPayee: string; toOwner: string };
  /** For judges-drawn: the judges' names. For judge-refused: the refused judge. */
  names?: (string | null)[];
}

/** One check against the escrow: ok = the file's fingerprint is the one recorded on chain. */
export type HashCheck = "ok" | "changed" | "missing" | "not-on-chain";

export interface EvidenceImage {
  /** What it is: the payer's receipt, or evidence added in the dispute. */
  kind: "receipt" | "evidence";
  by: StepActor;
  at: number;
  mime: string;
  /** The original file (null: deleted or cannot be opened). */
  bytes: Buffer | null;
  /** The fingerprint the escrow recorded (keccak256 of the file). */
  hash: string;
  /** Where the escrow recorded it. */
  onChain: { block: number; at: number } | null;
  check: HashCheck;
}

export interface EvidenceNote {
  by: StepActor;
  at: number;
  text: string;
  /** keccak256 of the text's canonical form (see noteHashOf in toman-disputes.ts). */
  hash: string;
  onChain: { block: number; at: number } | null;
  check: HashCheck;
}

export interface EvidenceCode {
  /** The bank's label for the code as the payer typed it (e.g. "کد پیگیری"). */
  label: string;
  code: string;
  /** The escrow marks the code's keyed fingerprint as used. */
  check: HashCheck;
}

export interface EvidenceFileInput {
  generatedAt: number;
  escrow: { address: string; chainId: number; dealId: string; partId: number; parts: number };
  /** 1 sale at a representative, 2 purchase at a representative, 3 large sale, 4 large purchase. */
  flow: 1 | 2 | 3 | 4;
  deal: {
    /** Toman per USDT. */
    rate: string;
    /** The whole deal, USDT base units (6 dp), and toman. */
    usdt: string;
    toman: string;
    /** card | pol | paya | satna | pos | transfer | cash */
    method: string | null;
    openedAt: number;
  };
  part: {
    /** USDT base units (6 dp) held for this part, and its toman. */
    usdt: string;
    toman: string | null;
    state: PartState;
    reason: DisputeReason | null;
    disputedAt: number | null;
    /** Deadlines from the escrow's clock (null: not in a dispute). */
    evidenceUntil: number | null;
    judge1Until: number | null;
    judge2Until: number | null;
    result: { toPayee: string; toOwner: string; by: "judge1" | "judge2" | "split" | "payer-gave-way" | "confirmer-gave-way" | "paid" } | null;
  };
  parties: EvidenceParty[];
  judges: { slot: 1 | 2; name: string | null; refusedBy: EvidenceSide | null }[];
  steps: EvidenceStep[];
  codes: EvidenceCode[];
  images: EvidenceImage[];
  notes: EvidenceNote[];
  /** The judge's written reason: its fingerprint is the decision's record on chain (null: the judge gave none). */
  decision: { judge: StepActor; text: string | null; hash: string | null; check: HashCheck } | null;
  /**
   * The same records as JSON, attached to the PDF as records.json (machine
   * readable, for a court's expert and the e2e): built by toman-disputes.ts.
   */
  records: unknown;
}
