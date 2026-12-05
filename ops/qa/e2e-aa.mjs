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
const { defineChain } = require("viem");
const { sendSponsoredUserOperation, readPaymasterCaps } = await import("../../packages/sdk/src/sponsor.ts");

const HOME = process.env.QA_HOME ?? `${process.env.HOME}/dovizir-qa`;
// E2E_DEPLOYMENT: any deployments/<chainId>.json (qa 31337 by default; the
// Celo fork rehearsal passes its 42220 file). Chain and paymaster caps come
// from the target itself, never from Base-era constants.
const dep = JSON.parse(readFileSync(process.env.E2E_DEPLOYMENT ?? `${HOME}/deployments/31337.json`, "utf8"));
const RPC = process.env.ANVIL_RPC ?? "http://127.0.0.1:8645";
const chainId = Number(await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })).json().then((j) => j.result));
const foundry = defineChain({ id: chainId, name: `target-${chainId}`, nativeCurrency: { name: "native", symbol: chainId === 42220 ? "CELO" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const BUNDLER = process.argv[2] ?? "http://127.0.0.1:4337";
const sarraf = privateKeyToAccount(process.env.SARRAF_KEY);

const pub = createPublicClient({ chain: foundry, transport: http(RPC) });
const owner = privateKeyToAccount(generatePrivateKey());
// As the app does: the RecoveryModule is an owner from creation.
const account = await toCoinbaseSmartAccount({ client: pub, owners: [owner, dep.recoveryModule], version: "1.1" });
console.log("account (counterfactual)", account.address);

// The desk approves the member (the sarraf's own tx; its desk is sponsored too in-app).
const wallet = createWalletClient({ account: sarraf, chain: foundry, transport: http(RPC) });
const reg = parseAbi(["function addMember(address)", "function isMember(address) view returns (bool)"]);
await pub.waitForTransactionReceipt({
  hash: await wallet.writeContract({ address: dep.memberRegistry, abi: reg, functionName: "addMember", args: [account.address] }),
});

// The chain's fees (2x base + small tip); sponsor clamps them to the deployed caps.
const fees = async () => {
  const block = await pub.getBlock();
  const tip = 1_000_000n; // 0.001 gwei
  return { maxFeePerGas: block.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip };
};
const bundler = createBundlerClient({ account, client: pub, transport: http(BUNDLER) });

const handle = `qa-${owner.address.slice(2, 8).toLowerCase()}`;
const before = await pub.readContract({ address: dep.paymaster, abi: parseAbi(["function getDeposit() view returns (uint256)"]), functionName: "getDeposit" });
const hash = await sendSponsoredUserOperation({
  bundler, account, paymaster: dep.paymaster, fees, caps: await readPaymasterCaps(pub, dep.paymaster),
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
const moduleIsOwner = await pub.readContract({ address: account.address, abi: parseAbi(["function isOwnerAddress(address) view returns (bool)"]), functionName: "isOwnerAddress", args: [dep.recoveryModule] });
const ok = r.success && resolved === account.address && recoverer === sarraf.address && eth === 0n && moduleIsOwner;
console.log(`userop ${r.success ? "succeeded" : "FAILED"} in tx ${r.receipt.transactionHash}`);
console.log(`@${handle} → ${resolved}`);
console.log(`recoverer → ${recoverer}`);
console.log(`RecoveryModule is an owner: ${moduleIsOwner}`);
const gasUsed = BigInt(r.actualGasUsed);
console.log(`gas used ${gasUsed} → at Celo's 200 gwei base fee: ${Number(gasUsed * 200n) / 1e9} CELO`);
console.log(`account balance ${eth}; paymaster paid ${Number(before - after) / 1e18} ${foundry.nativeCurrency.symbol} for this op`);
console.log(ok ? "E2E OK" : "E2E FAILED");
process.exit(ok ? 0 : 1);
