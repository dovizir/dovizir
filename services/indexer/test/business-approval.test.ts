import { describe, expect, it } from "vitest";
import { approvalOf, certifiedSarrafs, certStatus, everCertified, newSarrafOf } from "../src/derive.js";
import { openDb, upsertEvents } from "../src/db.js";
import { snapshot } from "../src/store.js";
import type { IndexedEvent } from "../src/types.js";

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const ev = (event: string, args: Record<string, string>, t: number, contract = "sarrafRegistry") =>
  ({ contract, event, args, blockNumber: t, blockTime: t, logIndex: 0, txHash: `0x${t}` }) as unknown as IndexedEvent;

const approved = ev("BusinessApproved", { sarraf: A, at: "100" }, 100);
const certified = ev("Certified", { sarraf: A }, 110);
const withdrawn = ev("BusinessApprovalWithdrawn", { sarraf: A, from: "1000", reason: "closed" }, 400);

describe("business approval", () => {
  it("has its date, and belongs to one desk", () => {
    expect(approvalOf([approved], A, 200)).toEqual({ approvedAt: 100 });
    expect(approvalOf([approved], B, 200)).toBeUndefined();
    // Years later it still stands.
    expect(approvalOf([approved], A, 100_000_000)).toEqual({ approvedAt: 100 });
  });

  it("a withdrawal ends the certification at its date, without any further event", () => {
    const e = [approved, certified, withdrawn];
    expect(approvalOf(e, A, 999)).toEqual({ approvedAt: 100, endsAt: 1000, reason: "closed" });
    expect(certStatus(e, A, 999)).toBe(true);
    expect(certStatus(e, A, 1000)).toBe(false);
    expect(certifiedSarrafs(e, 999)).toEqual([A]);
    expect(certifiedSarrafs(e, 1000)).toEqual([]);
    expect(approvalOf(e, A, 1000)).toBeUndefined();
    expect(everCertified(e, A)).toBe(true);
  });

  it("approved again in the notice: it goes on; after the end: a new certification is needed", () => {
    expect(certStatus([approved, certified, withdrawn, ev("BusinessApproved", { sarraf: A, at: "500" }, 500)], A, 5000)).toBe(true);
    const late = [approved, certified, withdrawn, ev("Decertified", { sarraf: A }, 1200), ev("BusinessApproved", { sarraf: A, at: "1200" }, 1200)];
    expect(certStatus(late, A, 5000)).toBe(false);
    expect(approvalOf(late, A, 5000)).toEqual({ approvedAt: 1200 });
  });

  it("the book says whether a desk is new", () => {
    const db = openDb(":memory:");
    upsertEvents(db, [
      ev("Deposited", { sarraf: A, amount: "9000000" }, 90, "reservePool"),
      ev("Deposited", { sarraf: B, amount: "9000000" }, 91, "reservePool"),
      approved, certified,
    ]);
    const s = snapshot(db, 200).sarrafs;
    expect(s.find((x) => x.sarraf === A)).toMatchObject({ everCertified: true, business: { approvedAt: 100 } });
    expect(s.find((x) => x.sarraf === B)).toMatchObject({ everCertified: false, certifiedOnChain: false });
    expect(s.find((x) => x.sarraf === B)).not.toHaveProperty("business");
  });

  it("an account shares the small limits of a sarraf that was never certified, also after leaving it", () => {
    const M = "0x00000000000000000000000000000000000000c1";
    const member = (event: string, args: Record<string, string>, t: number) => ev(event, { member: M, ...args }, t, "memberRegistry");
    const joinedB = member("MemberAdded", { sarraf: B }, 120);
    expect(newSarrafOf([certified, joinedB], M)).toBe(B);
    expect(newSarrafOf([certified, joinedB, member("MemberRemoved", { sarraf: B }, 130)], M)).toBe(B);
    expect(newSarrafOf([certified, joinedB, member("MemberLeft", { sarraf: B }, 130), member("MemberAdded", { sarraf: A }, 140)], M)).toBeNull();
    // Certified once is enough, for the sarraf and for its members.
    const lost = [certified, member("MemberAdded", { sarraf: A }, 120), ev("Decertified", { sarraf: A }, 130), member("MemberLeft", { sarraf: A }, 140)];
    expect(newSarrafOf(lost, M)).toBeNull();
    expect(newSarrafOf(lost, A)).toBeNull();
    // A sarraf without a certification, and an account nobody added, answer for themselves.
    expect(newSarrafOf([certified, joinedB], B.toUpperCase().replace("0X", "0x"))).toBe(B);
    expect(newSarrafOf([certified], M)).toBe(M);
  });
});
