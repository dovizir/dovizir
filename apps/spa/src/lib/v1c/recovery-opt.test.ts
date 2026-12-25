import { describe, expect, it, vi } from "vitest";
import { clearedByLeaving, everSetRecoverer, MAX_TAIL_BLOCKS, type RecoveryHistoryDeps } from "./recovery-opt";

const S = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const ZERO = "0x0000000000000000000000000000000000000000";
const M = "0x00000000000000000000000000000000000000cc";

const deps = (o: Partial<RecoveryHistoryDeps> & { ever?: boolean; known?: boolean; completeTo?: string } = {}): RecoveryHistoryDeps => ({
  module: M,
  indexed: async () => ({ module: M, known: o.known ?? true, ever: o.ever ?? false, completeTo: o.completeTo ?? "100" }),
  head: o.head ?? (async () => 110n),
  logs: o.logs ?? (async () => 0),
});
describe("has the member ever set or cleared a recoverer? (whether to ask)", () => {
  it("never: the choice may be offered", async () => {
    expect(await everSetRecoverer(deps())).toBe(false);
  });
  it("turned off on another device (indexed): not asked again", async () => {
    expect(await everSetRecoverer(deps({ ever: true }))).toBe(true);
  });
  it("turned off moments ago, not yet indexed: the RPC tail shows it", async () => {
    const logs = vi.fn(async () => 1);
    expect(await everSetRecoverer(deps({ logs }))).toBe(true);
    expect(logs).toHaveBeenCalledWith(101n, 110n);
  });
  it("unknown when the history cannot be determined", async () => {
    const fail = async () => { throw new Error("down"); };
    expect(await everSetRecoverer({ ...deps(), indexed: fail })).toBeNull();
    expect(await everSetRecoverer(deps({ known: false }))).toBeNull();
    expect(await everSetRecoverer(deps({ logs: fail }))).toBeNull();
    expect(await everSetRecoverer(deps({ head: async () => 101n + MAX_TAIL_BLOCKS }))).toBeNull();
    expect(await everSetRecoverer({ ...deps(), module: OTHER })).toBeNull();
  });
});

describe("recovery prompt: cleared by leaving vs turned off", () => {
  const run = (o: { indexed?: string | null; sets?: { sarraf: string; txHash: string }[]; leftTxs?: string[]; known?: boolean; head?: bigint } = {}) =>
    clearedByLeaving({
      module: M,
      indexed: async () => ({ module: M, known: o.known ?? true, clearedByLeave: o.indexed ?? null, completeTo: "100" }),
      head: async () => o.head ?? 110n,
      tail: async () => ({ sets: o.sets ?? [], leftTxs: o.leftTxs ?? [] }),
    });
  it("prompts after a leave, indexed or still only on the RPC", async () => {
    expect(await run({ indexed: "0x02" })).toBe("0x02");
    expect(await run({ sets: [{ sarraf: ZERO, txHash: "0x09" }], leftTxs: ["0x09"] })).toBe("0x09");
  });
  it("never prompts after an explicit opt-out, even one newer than the index", async () => {
    expect(await run()).toBeNull();
    expect(await run({ indexed: "0x02", sets: [{ sarraf: ZERO, txHash: "0x0a" }] })).toBeNull();
    expect(await run({ indexed: "0x02", sets: [{ sarraf: S, txHash: "0x0a" }] })).toBeNull();
  });
  it("never prompts when the history cannot be determined", async () => {
    expect(await run({ indexed: "0x02", known: false })).toBeNull();
    expect(await run({ indexed: "0x02", head: 101n + MAX_TAIL_BLOCKS })).toBeNull();
    const down = async () => { throw new Error("down"); };
    expect(await clearedByLeaving({ module: M, indexed: down, head: async () => 1n, tail: async () => ({ sets: [], leftTxs: [] }) })).toBeNull();
  });
});
