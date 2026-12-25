// A link's ?sarraf= must not replace the sarraf of an account that is already a
// member: the app would call the real sarraf an intruder and offer to leave it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureJoinSarraf, clearEmbeddedWallet, getJoinedSarraf, setJoinedSarraf, setSponsoredPin } from "./account";

const REAL = "0x00000000000000000000000000000000000000a1";
const EVIL = "0x00000000000000000000000000000000000000e1";

beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    },
  });
});

describe("invite capture", () => {
  it("before membership, the latest invite wins", () => {
    captureJoinSarraf(`?sarraf=${REAL}`);
    captureJoinSarraf(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(EVIL);
  });
  it("a member's chosen sarraf is not replaced by a link", () => {
    setJoinedSarraf(REAL);
    setSponsoredPin(true);
    captureJoinSarraf(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(REAL);
  });
  it("a member with no invite on this device gets none from a link", () => {
    setSponsoredPin(true);
    captureJoinSarraf(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBeNull();
  });
  it("links work again after leaving, and after a wallet reset", () => {
    setSponsoredPin(true);
    setSponsoredPin(false);
    captureJoinSarraf(`?sarraf=${REAL}`);
    expect(getJoinedSarraf()).toBe(REAL);
    setSponsoredPin(true);
    clearEmbeddedWallet();
    captureJoinSarraf(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(EVIL);
  });
});
