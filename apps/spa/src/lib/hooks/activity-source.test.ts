// The consumer home never triggers a passkey prompt by itself (PR #91 review):
// without a live read session the activity card makes NO session request and
// uses the RPC glance; with one, it reads the indexer.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadActivity } from "./activity-source";

describe("home recent activity: no prompt on mount", () => {
  it("without a live session: no indexer/session call, RPC glance, full=false", async () => {
    const fromIndexer = vi.fn(async () => ["indexer"]);
    const fromRpc = vi.fn(async () => ["rpc"]);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const r = await loadActivity({ sessionLive: () => false, fromIndexer, fromRpc });
      expect(r).toEqual({ items: ["rpc"], full: false });
      expect(fromIndexer).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled(); // no /session/challenge, no /session
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("with a live session: the indexer's full history", async () => {
    const fromRpc = vi.fn(async () => ["rpc"]);
    expect(await loadActivity({ sessionLive: () => true, fromIndexer: async () => ["indexer"], fromRpc })).toEqual({
      items: ["indexer"],
      full: true,
    });
    expect(fromRpc).not.toHaveBeenCalled();
  });

  it("a live session but the indexer fails: RPC glance, still no prompt", async () => {
    const r = await loadActivity({
      sessionLive: () => true,
      fromIndexer: async () => { throw new Error("401"); },
      fromRpc: async () => ["rpc"],
    });
    expect(r).toEqual({ items: ["rpc"], full: false });
  });

  it("the home hook itself never starts a session (no ensure/wrap)", () => {
    const src = readFileSync(join(__dirname, "use-activity.ts"), "utf8");
    expect(src).not.toMatch(/useRampSession|\.ensure\(|\.wrap\(|\/session/);
    expect(src).toMatch(/rampSessionFor\(/);
  });
});
