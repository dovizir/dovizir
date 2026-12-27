import { describe, expect, it } from "vitest";
import { suspensionOf } from "../src/derive.js";
import type { IndexedEvent } from "../src/types.js";

const desk = "0x00000000000000000000000000000000000000aa";
const ev = (event: string, args: Record<string, string>, blockNumber: number) =>
  ({ contract: "sarrafRegistry", event, args, blockNumber, blockTime: blockNumber, logIndex: 0 }) as unknown as IndexedEvent;

describe("suspensionOf", () => {
  const announced = ev("SuspensionAnnounced", { sarraf: desk.toUpperCase().replace("0X", "0x"), from: "1000", reason: "why" }, 1);

  it("is what was last announced, until lifted", () => {
    expect(suspensionOf([], desk)).toBeUndefined();
    expect(suspensionOf([announced], desk)).toEqual({ from: 1000, reason: "why" });
    expect(suspensionOf([announced, ev("SuspensionLifted", { sarraf: desk }, 2)], desk)).toBeUndefined();
  });

  it("belongs to one desk", () => {
    expect(suspensionOf([announced], "0x00000000000000000000000000000000000000bb")).toBeUndefined();
  });
});
