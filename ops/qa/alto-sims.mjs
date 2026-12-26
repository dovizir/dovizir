#!/usr/bin/env node
// alto-sims.mjs — pre-deploy Alto's simulation contracts at the deterministic
// addresses Alto itself computes (CREATE2 via 0x4e59…956C, salt =
// keccak256(utility address)), so its startup check finds them. Alto's own
// deploy fails on a very low basefee (it sends a 1 gwei tip over a
// ~0.002 gwei fee cap). Idempotent.
import { createRequire } from "node:module";
const HOME = process.env.QA_HOME ?? `${process.env.HOME}/dovizir-qa`;
const require = createRequire(`${HOME}/alto/package.json`);
const { createPublicClient, createWalletClient, http, concat, keccak256, getContractAddress } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const C = `${HOME}/alto/node_modules/@pimlico/alto/esm/contracts`;
const jsons = [
  "PimlicoSimulations.sol/PimlicoSimulations.json",
  "EntryPointSimulations.sol/EntryPointSimulations07.json",
  "EntryPointSimulations.sol/EntryPointSimulations08.json",
  "EntryPointSimulations.sol/EntryPointSimulations09.json",
];
const DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const rpc = process.env.ANVIL_RPC; // no default: this sends transactions
if (!rpc) throw new Error("alto-sims.mjs: set ANVIL_RPC (your own chain)");
const utility = privateKeyToAccount(process.env.BUNDLER_UTILITY_KEY);
const deployer = privateKeyToAccount(process.env.DEPLOYER_KEY);
const pub = createPublicClient({ transport: http(rpc) });
const wallet = createWalletClient({ transport: http(rpc), account: deployer });
const salt = keccak256(utility.address);
if ((await pub.getCode({ address: DEPLOYER })) in { undefined: 1, "0x": 1 }) throw new Error("no CREATE2 deployer on chain");
for (const j of jsons) {
  const bytecode = require(`${C}/${j}`).bytecode.object;
  const address = getContractAddress({ opcode: "CREATE2", bytecode, salt, from: DEPLOYER });
  const code = await pub.getCode({ address });
  if (code && code !== "0x") { console.log(`  = ${j.split("/")[1]} ${address}`); continue; }
  const gasPrice = (await pub.getGasPrice()) * 2n + 1n;
  const hash = await wallet.sendTransaction({ chain: null, to: DEPLOYER, data: concat([salt, bytecode]), gasPrice, gas: 15_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  const ok = r.status === "success" && (await pub.getCode({ address })) !== "0x";
  console.log(`  ${ok ? "+" : "FAILED"} ${j.split("/")[1]} ${address}`);
  if (!ok) process.exit(1);
}
