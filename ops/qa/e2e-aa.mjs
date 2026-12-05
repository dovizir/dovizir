#!/usr/bin/env node
// e2e-aa.mjs — prove the v1 staging's sponsored-gas path end to end:
// a brand-new Coinbase Smart Wallet with ZERO ETH, approved by the qa sarraf,
// sends its FIRST UserOperation (deploy account + claim @handle + choose its
// recoverer) through our self-hosted Alto, gas paid by DovizirPaymaster.
// Usage: services/indexer/node_modules/.bin/tsx ops/qa/e2e-aa.mjs [bundlerUrl]
//        (default http://127.0.0.1:4337; tsx so it can import the SDK source)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { toCoinbaseSmartAccount, createBundlerClient } = require("viem/account-abstraction");
const { foundry } = require("viem/chains");
const { sendSponsoredUserOperation } = await import("../../packages/sdk/src/sponsor.ts");

const HOME = process.env.QA_HOME ?? `${process.env.HOME}/dovizir-qa`;
const dep = JSON.parse(readFileSync(`${HOME}/deployments/31337.json`, "utf8"));
const RPC = process.env.ANVIL_RPC ?? "http://127.0.0.1:8645";
const BUNDLER = process.argv[2] ?? "http://127.0.0.1:4337";
const sarraf = privateKeyToAccount(process.env.SARRAF_KEY);

const pub = createPublicClient({ chain: foundry, transport: http(RPC) });
const owner = privateKeyToAccount(generatePrivateKey());
const account = await toCoinbaseSmartAccount({ client: pub, owners: [owner], version: "1.1" });
console.log("account (counterfactual)", account.address);

// The desk approves the member (the sarraf's own tx; its desk is sponsored too in-app).
const wallet = createWalletClient({ account: sarraf, chain: foundry, transport: http(RPC) });
const reg = parseAbi(["function addMember(address)", "function isMember(address) view returns (bool)"]);
await pub.waitForTransactionReceipt({
  hash: await wallet.writeContract({ address: dep.memberRegistry, abi: reg, functionName: "addMember", args: [account.address] }),
});

// Base-like fees, inside the paymaster's caps (≤0.5 gwei, tip ≤0.01 gwei).
const fees = async () => {
  const block = await pub.getBlock();
  const tip = 1_000_000n; // 0.001 gwei
  return { maxFeePerGas: block.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip };
};
const bundler = createBundlerClient({ account, client: pub, transport: http(BUNDLER) });

const handle = `qa-${owner.address.slice(2, 8).toLowerCase()}`;
const before = await pub.readContract({ address: dep.paymaster, abi: parseAbi(["function getDeposit() view returns (uint256)"]), functionName: "getDeposit" });
const hash = await sendSponsoredUserOperation({
  bundler, account, paymaster: dep.paymaster, fees,
  calls: [
    { to: dep.handleRegistry, data: encodeFunctionData({ abi: parseAbi(["function claim(string)"]), args: [handle] }) },
    { to: dep.recoveryModule, data: encodeFunctionData({ abi: parseAbi(["function setRecoverer(address)"]), args: [sarraf.address] }) },
  ],
});
const r = await bundler.waitForUserOperationReceipt({ hash });
const after = await pub.readContract({ address: dep.paymaster, abi: parseAbi(["function getDeposit() view returns (uint256)"]), functionName: "getDeposit" });

const resolved = await pub.readContract({ address: dep.handleRegistry, abi: parseAbi(["function resolve(string) view returns (address)"]), functionName: "resolve", args: [handle] });
const recoverer = await pub.readContract({ address: dep.recoveryModule, abi: parseAbi(["function recovererOf(address) view returns (address)"]), functionName: "recovererOf", args: [account.address] });
const eth = await pub.getBalance({ address: account.address });
const ok = r.success && resolved === account.address && recoverer === sarraf.address && eth === 0n;
console.log(`userop ${r.success ? "succeeded" : "FAILED"} in tx ${r.receipt.transactionHash}`);
console.log(`@${handle} → ${resolved}`);
console.log(`recoverer → ${recoverer}`);
console.log(`account ETH ${eth}; paymaster paid ${Number(before - after) / 1e18} ETH`);
console.log(ok ? "E2E OK" : "E2E FAILED");
process.exit(ok ? 0 : 1);
