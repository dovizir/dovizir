// A link's ?sarraf= must not replace the sarraf of an account that is already a
// member: the app would call the real sarraf an intruder and offer to leave it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sarrafSlug } from "@dovizir/sdk";
import { captureJoinSarraf, clearEmbeddedWallet, getJoinedSarraf, setJoinedSarraf, setSponsoredPin } from "./account";

const REAL = "0x00000000000000000000000000000000000000a1";
const EVIL = "0x00000000000000000000000000000000000000e1";
const slugs: Record<string, `0x${string}`> = { [sarrafSlug(REAL)]: REAL };
const capture = (search: string) => captureJoinSarraf(search, async (slug) => slugs[slug] ?? null);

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
  it("before membership, the latest invite wins", async () => {
    await capture(`?sarraf=${REAL}`);
    await capture(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(EVIL);
  });
  it("a member's chosen sarraf is not replaced by a link", async () => {
    setJoinedSarraf(REAL);
    setSponsoredPin(true);
    await capture(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(REAL);
  });
  it("a member with no invite on this device gets none from a link", async () => {
    setSponsoredPin(true);
    await capture(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBeNull();
  });
  it("links work again after leaving, and after a wallet reset", async () => {
    setSponsoredPin(true);
    setSponsoredPin(false);
    await capture(`?sarraf=${REAL}`);
    expect(getJoinedSarraf()).toBe(REAL);
    setSponsoredPin(true);
    clearEmbeddedWallet();
    await capture(`?sarraf=${EVIL}`);
    expect(getJoinedSarraf()).toBe(EVIL);
  });
  it("an invite carries the sarraf's slug; an unknown one captures nothing", async () => {
    await capture(`?sarraf=${sarrafSlug(EVIL)}`);
    expect(getJoinedSarraf()).toBeNull();
    await capture(`?sarraf=${sarrafSlug(REAL)}`);
    expect(getJoinedSarraf()).toBe(REAL);
  });
});
