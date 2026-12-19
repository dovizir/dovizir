/**
 * The persona switcher (customer ⇄ sarraf desk) is dev tooling: it renders only
 * when isDevChain() is true. Pin the env combinations that matter so the qa
 * (Celo Sepolia) and production builds can never show it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { isDevChain } from "@dovizir/sdk";

const KEYS = ["NEXT_PUBLIC_CHAIN_ID", "NEXT_PUBLIC_DEV_CHAIN", "NEXT_PUBLIC_RPC_URL"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function env(vars: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("persona switcher gate (isDevChain)", () => {
  it("is hidden on qa: Celo Sepolia, DEV_CHAIN=0, public RPC proxy", () => {
    env({
      NEXT_PUBLIC_CHAIN_ID: "11142220",
      NEXT_PUBLIC_DEV_CHAIN: "0",
      NEXT_PUBLIC_RPC_URL: "https://qa.dovizir.com/_rpc",
    });
    expect(isDevChain()).toBe(false);
  });

  it("is hidden on Celo mainnet even with the dev flag", () => {
    env({ NEXT_PUBLIC_CHAIN_ID: "42220", NEXT_PUBLIC_DEV_CHAIN: "1" });
    expect(isDevChain()).toBe(false);
  });

  it("shows on the local anvil", () => {
    env({ NEXT_PUBLIC_CHAIN_ID: "31337" });
    expect(isDevChain()).toBe(true);
  });
});
