/**
 * What happened to one toman part, read from the escrow's own events, and
 * the evidence file built from it (toman-evidence-types.ts): the timeline,
 * the result, and every fingerprint checked against what the escrow
 * recorded. Used by the dispute routes (the app's view) and the PDF.
 */
import { keccak256, toHex, type Hex } from "viem";
import type { DB } from "./db.js";
import type { DataKey } from "./toman-crypto.js";
import { codeHashOf } from "./toman-sales.js";
import { checkedName } from "./toman-store.js";
import {
  evidenceContent,
  evidenceOfPart,
  noteHashOf,
  reasonByHash,
  reasonHashOf,
  ZERO,
  type ChainDeal,
  type ChainPart,
  type DealContext,
  type DisputeChain,
  type EscrowLog,
} from "./toman-disputes.js";
import type {
  DisputeReason,
  EvidenceCode,
  EvidenceFileInput,
  EvidenceImage,
  EvidenceNote,
  EvidenceParty,
  EvidenceRole,
  EvidenceSide,
  EvidenceStep,
  HashCheck,
  StepActor,
} from "./toman-evidence-types.js";

const lc = (a: string) => a.toLowerCase();
const ZERO32 = `0x${"0".repeat(64)}`;

export interface Naming {
  homeOf: (account: string) => string | undefined;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
}

export type Outcome = "judge1" | "judge2" | "split" | "payer-gave-way" | "confirmer-gave-way" | "paid" | "returned";

export interface PartHistory {
  steps: EvidenceStep[];
  /** Every judge ever drawn for the part (refused ones included). */
  judgesEver: string[];
  /** Who opened the dispute: a side, the sarraf whose hawala it is ("owner"), or the escrow itself after three days without an answer. */
  openedBy: EvidenceSide | "owner" | "auto" | null;
  result: { toPayee: bigint; toOwner: bigint; by: Outcome } | null;
  /** The fingerprint the payer marked the part sent with (receipt, else tracking code). */
  sentRef: string | null;
  sentAt: { block: number; at: number } | null;
  /** The transaction that marked the part sent (its input carries the tracking code's hash). */
  sentTx: string | null;
  /** Evidence events of this part: fingerprint → who and where. */
  evidence: { hash: string; by: string; block: number; at: number }[];
  /** The decision's record: the judge and the written reason's fingerprint (null: the judge gave none). */
  decision: { judge: string; ref: string | null; block: number; at: number } | null;
}

/** Who an address is in this deal (never shown as an address). */
export function actorOf(a: string, deal: ChainDeal, part: ChainPart, judgesEver: string[], names: (a: string) => string | null): StepActor {
  const x = lc(a);
  if (x === deal.customer) return { role: "customer", name: names(x) };
  if (x === deal.sarraf) return { role: "sarraf", name: names(x) };
  if (x === part.payer || x === part.confirmer || x === deal.floatRep) return { role: "representative", name: names(x) };
  const j = judgesEver.indexOf(x);
  if (j >= 0) return { role: "judge", slot: x === part.judge2 ? 2 : 1, name: names(x) };
  return { role: "anyone", name: null };
}

export const sideOf = (a: string, part: ChainPart): EvidenceSide | null => (lc(a) === part.payer ? "payer" : lc(a) === part.confirmer ? "confirmer" : null);

/** The part's history from the deal's events. */
export function historyOf(logs: EscrowLog[], partId: number, deal: ChainDeal, part: ChainPart, names: (a: string) => string | null): PartHistory {
  const mine = (l: EscrowLog) => l.args.partId === undefined || Number(l.args.partId) === partId;
  const judgesEver: string[] = [];
  for (const l of logs)
    if (l.name === "JudgesDrawn" && mine(l))
      for (const j of [l.args.judge1, l.args.judge2] as string[]) if (j && lc(j) !== ZERO && !judgesEver.includes(lc(j))) judgesEver.push(lc(j));
  const who = (a: string) => actorOf(a, deal, part, judgesEver, names);
  const steps: EvidenceStep[] = [];
  let openedBy: PartHistory["openedBy"] = null;
  let result: PartHistory["result"] = null;
  let sentRef: string | null = null;
  let sentAt: PartHistory["sentAt"] = null;
  let sentTx: string | null = null;
  let decision: PartHistory["decision"] = null;
  const evidence: PartHistory["evidence"] = [];

  let state = 0;
  let closer: { by: string; tx: string } | null = null;
  let decidedTx: string | null = null;
  let silentTx: string | null = null;
  let confirmedInDispute = false;
  for (const l of logs) {
    if (!mine(l)) continue;
    const a = l.args;
    const base = { at: l.time, block: l.block };
    switch (l.name) {
      case "DealOpened":
        steps.push({ ...base, kind: "opened", by: who(a.owner as string) });
        break;
      case "PayerAssigned":
        if (lc(a.payer as string) !== ZERO) steps.push({ ...base, kind: "assigned", by: { role: "sarraf", name: names(deal.sarraf) }, names: [names(lc(a.payer as string))] });
        break;
      case "PartStatus": {
        const st = Number(a.state);
        const by = a.by as string;
        const ref = (a.ref as string).toLowerCase();
        if (st === 1) {
          sentRef = ref === ZERO32 ? null : ref;
          sentAt = { block: l.block, at: l.time };
          sentTx = l.tx;
          steps.push({ ...base, kind: "sent", by: who(by), ...(sentRef ? { ref: sentRef } : {}) });
        } else if (st === 2) {
          if (state === 3 || state === 4) confirmedInDispute = true;
          // By silence: the one who settled it did not confirm anything.
          if (silentTx === l.tx) steps.push({ ...base, kind: "received-by-silence", by: { role: "anyone", name: null } });
          else steps.push({ ...base, kind: "confirmed", by: who(by) });
        } else if (st === 3 && state === 3) {
          // A part is disputed once at most: "disputed" again is a judge's decision, also without a reason.
          const reason = ref === ZERO32 ? null : ref;
          decidedTx = l.tx;
          decision = { judge: lc(by), ref: reason, block: l.block, at: l.time };
          steps.push({ ...base, kind: "decided", by: who(by), ...(reason ? { ref: reason } : {}) });
        } else if (st === 4) steps.push({ ...base, kind: "undecided", by: who(by) });
        else if (st === 5) closer = { by: lc(by), tx: l.tx };
        if (st !== 5) state = st;
        break;
      }
      case "Disputed": {
        const reason = Number(a.reason) as DisputeReason;
        openedBy = reason === 0 ? "auto" : (sideOf(a.by as string, part) ?? "owner");
        steps.push({ ...base, kind: reason === 0 ? "auto-disputed" : "disputed", by: reason === 0 ? { role: "anyone", name: null } : who(a.by as string), reason });
        break;
      }
      case "ReceivedBySilence":
        silentTx = l.tx; // its PartStatus Confirmed follows in the same transaction
        break;
      case "Evidence":
        evidence.push({ hash: lc(a.hash as string), by: lc(a.by as string), block: l.block, at: l.time });
        steps.push({ ...base, kind: "evidence", by: who(a.by as string), ref: lc(a.hash as string) });
        break;
      case "JudgesDrawn":
        steps.push({ ...base, kind: "judges-drawn", by: { role: "anyone", name: null }, names: [a.judge1, a.judge2].filter((j) => lc(j as string) !== ZERO).map((j) => names(lc(j as string))) });
        break;
      case "JudgeRefused":
        steps.push({ ...base, kind: "judge-refused", by: who(a.by as string), names: [names(lc(a.refused as string))] });
        break;
      case "PartClosed": {
        const toPayee = a.toPayee as bigint;
        const toOwner = a.toOwner as bigint;
        const amounts = { toPayee: toPayee.toString(), toOwner: toOwner.toString() };
        const by = closer?.by ?? ZERO;
        let out: Outcome;
        if (decidedTx && decidedTx === l.tx) {
          out = decision && decision.judge === part.judge2 && part.judge2 !== ZERO ? "judge2" : "judge1";
          const d = [...steps].reverse().find((s) => s.kind === "decided");
          if (d) d.amounts = amounts;
        } else if (toPayee === 0n && (by === part.payer || (state === 0 && by === deal.sarraf))) {
          out = state === 3 || state === 4 || state === 1 ? "payer-gave-way" : "returned";
          steps.push({ ...base, kind: "returned", by: who(by), amounts });
        } else if (state === 3 || state === 4) {
          out = "split";
          steps.push({ ...base, kind: "split", by: who(by), amounts });
        } else {
          out = "returned";
          steps.push({ ...base, kind: "returned", by: who(by), amounts });
        }
        result = { toPayee, toOwner, by: out };
        state = 5;
        break;
      }
      case "DealPaid":
        if (state === 2) {
          steps.push({ ...base, kind: "paid", by: { role: "anyone", name: null }, amounts: { toPayee: part.amount.toString(), toOwner: "0" } });
          result = { toPayee: part.amount, toOwner: 0n, by: confirmedInDispute ? "confirmer-gave-way" : "paid" };
          state = 5;
        }
        break;
    }
  }

  return { steps, judgesEver, openedBy, result, sentRef, sentAt, sentTx, evidence, decision };
}

/** Names as the evidence file shows them: the checked name, else the handle; a sarraf by its business name. */
export function namer(db: DB, key: DataKey | null, n: Naming, deal: ChainDeal): (a: string) => string | null {
  return (a: string) => {
    const x = lc(a);
    const biz = n.sarrafName(x);
    if (biz && (x === deal.sarraf || x === deal.custSarraf || !n.homeOf(x))) return biz;
    if (key) {
      const c = checkedName(db, key, x, n.homeOf(x));
      if (c) return c.name;
    }
    const h = n.handleOf(x);
    return h ? `@${h}` : biz;
  };
}

export function partiesOf(db: DB, key: DataKey | null, n: Naming, deal: ChainDeal, part: ChainPart, names: (a: string) => string | null): EvidenceParty[] {
  const out: EvidenceParty[] = [];
  const add = (a: string, role: EvidenceRole) => {
    if (out.some((p) => p.role === role && p.side === sideOf(a, part))) return;
    const c = key && role !== "sarraf" ? checkedName(db, key, a, n.homeOf(a)) : null;
    out.push({
      role,
      side: sideOf(a, part),
      name: role === "sarraf" ? n.sarrafName(a) : (c?.name ?? names(a)),
      handle: n.handleOf(a),
      checked: c ? { by: n.sarrafName(c.sarraf), method: c.method, at: c.checkedAt } : null,
    });
  };
  const roleOf = (a: string): EvidenceRole => (a === deal.customer ? "customer" : a === deal.sarraf ? "sarraf" : "representative");
  add(part.payer, roleOf(part.payer));
  add(part.confirmer, roleOf(part.confirmer));
  if (deal.sarraf !== part.payer && deal.sarraf !== part.confirmer) add(deal.sarraf, "sarraf");
  return out;
}

const imgHash = (b: Buffer) => keccak256(toHex(b));

/** The judges now (slot 1 decides first), then the ones a side refused. */
export function judgesOf(part: ChainPart, names: (a: string) => string | null): EvidenceFileInput["judges"] {
  const out: EvidenceFileInput["judges"] = [];
  if (part.judge1 !== ZERO) out.push({ slot: 1, name: names(part.judge1), refusedBy: null });
  if (part.judge2 !== ZERO) out.push({ slot: 2, name: names(part.judge2), refusedBy: null });
  if (part.refusedByPayer !== ZERO) out.push({ slot: 1, name: names(part.refusedByPayer), refusedBy: "payer" });
  if (part.refusedByConfirmer !== ZERO) out.push({ slot: 1, name: names(part.refusedByConfirmer), refusedBy: "confirmer" });
  return out;
}

/** Build the evidence file: the history, the parties, and every file checked against the escrow. */
export async function evidenceFile(
  db: DB,
  key: DataKey | null,
  n: Naming,
  chain: DisputeChain,
  ctx: DealContext,
  dealId: bigint,
  partId: number,
  deal: ChainDeal,
  part: ChainPart,
  logs: EscrowLog[],
  now: number,
): Promise<EvidenceFileInput> {
  const names = namer(db, key, n, deal);
  const h = historyOf(logs, partId, deal, part, names);
  const who = (a: string) => actorOf(a, deal, part, h.judgesEver, names);
  const images: EvidenceImage[] = [];
  const codes: EvidenceCode[] = [];
  // A receipt or a tracking code is "ok" only if THIS part recorded it: the receipt
  // as the ref of its Sent status (or one of its Evidence events), the code inside
  // the transaction that marked it sent (the escrow keeps codes only in
  // usedEvidence, which any deal could have filled). Chain errors fail the file:
  // a court-facing "not on chain" must never come from a dropped RPC call.
  const partHashes = new Set(h.evidence.map((e) => e.hash));
  let sentInput: string | null = null;
  const inSentTx = async (x: string) => {
    if (!h.sentTx) return false;
    sentInput ??= (await chain.txInput(h.sentTx as Hex)).toLowerCase();
    return sentInput.includes(lc(x).slice(2));
  };
  for (const r of ctx.receipts(partId)) {
    const byActor: StepActor =
      r.by === "customer" ? { role: "customer", name: names(deal.customer) } : { role: "representative", name: names(deal.customer === part.payer ? part.confirmer : part.payer) };
    if (r.receiptHash) {
      const hash = lc(r.receiptHash);
      const onChain = h.sentRef === hash && h.sentAt ? h.sentAt : null;
      const recorded = onChain !== null || partHashes.has(hash);
      const check: HashCheck = !r.bytes ? "missing" : imgHash(r.bytes) !== hash ? "changed" : recorded ? "ok" : "not-on-chain";
      images.push({ kind: "receipt", by: byActor, at: r.at, mime: r.mime ?? "application/octet-stream", bytes: r.bytes, hash, onChain, check });
    }
    if (r.codeHash) {
      const hash = lc(r.codeHash);
      const recorded = h.sentRef === hash || (await inSentTx(hash));
      let check: HashCheck = r.code === null ? "missing" : recorded ? "ok" : "not-on-chain";
      if (r.code !== null && key && codeHashOf(key, r.code) !== hash) check = "changed";
      codes.push({ label: r.codeLabel ?? "", code: r.code ?? "", check });
    }
  }
  const notes: EvidenceNote[] = [];
  const stored = evidenceOfPart(db, dealId, partId);
  for (const e of h.evidence) {
    const row = stored.find((x) => x.hash === e.hash);
    const onChain = { block: e.block, at: e.at };
    const content = row && key ? evidenceContent(db, key, row.id) : null;
    if (content?.kind === "note") {
      notes.push({ by: who(e.by), at: row!.createdAt, text: content.text, hash: e.hash, onChain, check: noteHashOf(dealId, partId, content.text) === e.hash ? "ok" : "changed" });
    } else {
      const bytes = content?.kind === "image" ? content.bytes : null;
      images.push({
        kind: "evidence",
        by: who(e.by),
        at: row?.createdAt ?? e.at,
        mime: content?.kind === "image" ? content.mime : (row?.mime ?? "application/octet-stream"),
        bytes,
        hash: e.hash,
        onChain,
        check: !bytes ? "missing" : imgHash(bytes) === e.hash ? "ok" : "changed",
      });
    }
  }
  let decision: EvidenceFileInput["decision"] = null;
  if (h.decision) {
    const r = h.decision.ref ? reasonByHash(db, key, h.decision.ref) : null;
    const toPayee = h.result?.toPayee ?? 0n;
    const check: HashCheck = !r || r.text === null ? "missing" : reasonHashOf(dealId, partId, toPayee, r.text) === h.decision.ref ? "ok" : "changed";
    decision = { judge: who(h.decision.judge), text: r?.text ?? null, hash: h.decision.ref, check };
  }
  const disputed = part.disputedAt > 0 ? part.disputedAt : null;
  const toman = ctx.partToman(partId, part.amount);
  const file: EvidenceFileInput = {
    generatedAt: now,
    escrow: { address: chain.address, chainId: chain.chainId, dealId: dealId.toString(), partId, parts: deal.parts },
    flow: ctx.flow,
    deal: { rate: ctx.rate.toString(), usdt: ctx.usdt.toString(), toman: ctx.toman.toString(), method: ctx.method, openedAt: ctx.openedAt },
    part: {
      usdt: part.amount.toString(),
      toman: toman === null ? null : toman.toString(),
      state: part.state,
      reason: disputed ? (part.reason as DisputeReason) : null,
      disputedAt: disputed,
      evidenceUntil: disputed ? disputed + 24 * 3600 : null,
      judge1Until: disputed && part.judge1 !== ZERO ? disputed + 24 * 3600 + 3 * 86_400 : null,
      judge2Until: disputed && part.judge2 !== ZERO ? disputed + 24 * 3600 + 6 * 86_400 : null,
      result: h.result ? { toPayee: h.result.toPayee.toString(), toOwner: h.result.toOwner.toString(), by: h.result.by === "returned" ? "payer-gave-way" : h.result.by } : null,
    },
    parties: partiesOf(db, key, n, deal, part, names),
    judges: judgesOf(part, names),
    steps: h.steps,
    codes,
    images,
    notes,
    decision,
    records: null,
  };
  file.records = {
    escrow: file.escrow,
    part: {
      state: part.state,
      usdt: part.amount.toString(),
      toPayee: h.result ? h.result.toPayee.toString() : null,
      toOwner: h.result ? h.result.toOwner.toString() : null,
      outcome: file.part.result?.by ?? null,
      reason: file.part.reason,
      disputedAt: file.part.disputedAt,
      judges: file.judges.filter((j) => !j.refusedBy).map((j) => ({ slot: j.slot, name: j.name })),
      refused: file.judges.filter((j) => j.refusedBy).map((j) => ({ by: j.refusedBy, name: j.name })),
    },
    steps: h.steps.map((s) => ({ kind: s.kind, block: s.block, at: s.at, ...(s.ref ? { ref: s.ref } : {}), ...(s.amounts ? { amounts: s.amounts } : {}), ...(s.reason !== undefined ? { reason: s.reason } : {}) })),
    fingerprints: [
      ...images.map((i) => ({ kind: i.kind, hash: i.hash, check: i.check, block: i.onChain?.block ?? null })),
      ...notes.map((x) => ({ kind: "note", hash: x.hash, check: x.check, block: x.onChain?.block ?? null })),
      ...(decision?.hash ? [{ kind: "reason", hash: decision.hash, check: decision.check, block: h.decision!.block }] : []),
    ],
    codes: codes.map((c) => ({ label: c.label, check: c.check })),
    generatedAt: now,
  };
  return file;
}
