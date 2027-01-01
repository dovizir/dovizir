#!/usr/bin/env node
/**
 * seal-opener.mjs: the account that opens sealed payments (docs/design/sealed-pay.md),
 * i.e. the Coinbase Smart Wallet owned by SEAL_OPENER_KEY. Prints the address
 * only, never the key. Give it to DeployV1 as SEAL_OPENER, or to
 * SealedPay.setOpener (maintainer).
 *
 *   ( set -a; . ~/.dovizir-prod/indexer-secrets.env; set +a; RPC_URL=… node ops/prod/seal-opener.mjs )
 */
import { createRequire } from "node:module";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, encodeAbiParameters, http, parseAbi } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

const { RPC_URL, SEAL_OPENER_KEY } = process.env;
if (!RPC_URL || !/^0x[0-9a-fA-F]{64}$/.test(SEAL_OPENER_KEY ?? "")) {
  console.error("set RPC_URL and SEAL_OPENER_KEY (0x + 64 hex)");
  process.exit(2);
}
const owner = encodeAbiParameters([{ type: "address" }], [privateKeyToAccount(SEAL_OPENER_KEY).address]);
const client = createPublicClient({ transport: http(RPC_URL) });
try {
  console.log(await client.readContract({
    address: "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842", // Coinbase Smart Wallet factory v1.1
    abi: parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]),
    functionName: "getAddress",
    args: [[owner], 0n],
  }));
} catch {
  console.error("could not ask the chain (is the Coinbase factory deployed there?)"); // the error would quote RPC_URL
  process.exit(1);
}
