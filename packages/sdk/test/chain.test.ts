// Run: node --test packages/sdk/test/chain.test.ts  (Node ≥22 strips types)
// The chain is CONFIG, not code: the same build must target the qa anvil, a
// public testnet, or mainnet production by env alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getChain, getChainId, isDevChain, SUPPORTED_CHAIN_IDS } from "../src/chain.ts";

const withEnv = (env: Record<string, string | undefined>, fn: () => void) => {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fn(); } finally { process.env = saved; }
};

test("defaults to Celo Sepolia when no chain is configured (production is Celo)", () => {
  withEnv({ NEXT_PUBLIC_CHAIN_ID: undefined, NEXT_PUBLIC_RPC_URL: undefined }, () => {
    assert.equal(getChainId(), 11142220);
    assert.equal(getChain().id, 11142220);
  });
});

test("NEXT_PUBLIC_CHAIN_ID selects a production chain", () => {
  for (const id of [8453, 42161, 421614]) {
    withEnv({ NEXT_PUBLIC_CHAIN_ID: String(id) }, () => {
      assert.equal(getChain().id, id);
    });
  }
});

test("the configured RPC URL is the chain's default transport", () => {
  withEnv({ NEXT_PUBLIC_CHAIN_ID: "8453", NEXT_PUBLIC_RPC_URL: "https://rpc.example/base" }, () => {
    assert.deepEqual(getChain().rpcUrls.default.http, ["https://rpc.example/base"]);
  });
});

test("an unsupported chain id fails loudly instead of signing for the wrong chain", () => {
  withEnv({ NEXT_PUBLIC_CHAIN_ID: "1" }, () => {
    assert.throws(() => getChain(), /unsupported chain/i);
  });
  assert.ok(!SUPPORTED_CHAIN_IDS.includes(1));
});

test("the qa/dev anvil has its OWN chain id (31337), so its deployments never collide with a public chain's", () => {
  withEnv({ NEXT_PUBLIC_CHAIN_ID: "31337", NEXT_PUBLIC_RPC_URL: "https://qa.example/_rpc", NEXT_PUBLIC_DEV_CHAIN: undefined }, () => {
    assert.equal(getChain().id, 31337);
    assert.equal(isDevChain(), true, "31337 is always a throwaway chain");
  });
});

test("dev chain: explicit flag OR a localhost RPC — never a public chain", () => {
  withEnv({ NEXT_PUBLIC_DEV_CHAIN: "1", NEXT_PUBLIC_CHAIN_ID: "84532", NEXT_PUBLIC_RPC_URL: "/_rpc" }, () => {
    assert.equal(isDevChain(), true, "qa anvil behind a relative /_rpc proxy");
  });
  withEnv({ NEXT_PUBLIC_DEV_CHAIN: undefined, NEXT_PUBLIC_RPC_URL: "http://127.0.0.1:8545" }, () => {
    assert.equal(isDevChain(), true, "local anvil (old behaviour)");
  });
  withEnv({ NEXT_PUBLIC_DEV_CHAIN: undefined, NEXT_PUBLIC_RPC_URL: "https://sepolia.base.org" }, () => {
    assert.equal(isDevChain(), false);
  });
  // Dev personas carry PUBLIC anvil keys: the flag must not unlock them on a
  // production chain even if someone sets it by mistake.
  withEnv({ NEXT_PUBLIC_DEV_CHAIN: "1", NEXT_PUBLIC_CHAIN_ID: "8453" }, () => {
    assert.equal(isDevChain(), false, "mainnet is never a dev chain");
  });
  withEnv({ NEXT_PUBLIC_DEV_CHAIN: "1", NEXT_PUBLIC_CHAIN_ID: "42161" }, () => {
    assert.equal(isDevChain(), false, "mainnet is never a dev chain");
  });
});

test("Celo is a supported production chain and never a dev chain", () => {
  withEnv({ NEXT_PUBLIC_CHAIN_ID: "42220", NEXT_PUBLIC_DEV_CHAIN: "1", NEXT_PUBLIC_RPC_URL: "http://127.0.0.1:8545" }, () => {
    assert.equal(getChain().id, 42220);
    assert.equal(isDevChain(), false);
  });
  assert.ok(SUPPORTED_CHAIN_IDS.includes(11142220), "Celo Sepolia for rehearsal");
});
