import { parseAbi } from "viem";

export const handleRegistryAbi = parseAbi([
  "function resolve(string handle) view returns (address)",
  "function handleOf(address account) view returns (string)",
  "function claim(string handle)",
]);

export const recoveryModuleAbi = [
  {
    type: "function",
    name: "requestOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "x", type: "bytes32" },
          { name: "y", type: "bytes32" },
          { name: "readyAt", type: "uint64" },
          { name: "initiatedBy", type: "address" },
          { name: "cursor", type: "uint64" },
          { name: "started", type: "bool" },
        ],
      },
    ],
  },
  { type: "function", name: "cancel", stateMutability: "nonpayable", inputs: [{ name: "account", type: "address" }], outputs: [] },
  { type: "function", name: "recovererOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "setRecoverer", stateMutability: "nonpayable", inputs: [{ name: "sarraf", type: "address" }], outputs: [] },
] as const;

export const smartWalletOwnerAbi = parseAbi([
  "function addOwnerPublicKey(bytes32 x, bytes32 y)",
  "function removeOwnerAtIndex(uint256 index, bytes owner)",
]);

export const memberReadAbi = parseAbi([
  "function isMember(address) view returns (bool)",
  "function sarrafOf(address) view returns (address)",
]);

/** MemberRegistry.leave (extension; not in the frozen interface). */
export const memberLeaveAbi = parseAbi([
  "function leave(address nextSarraf)",
  "function REJOIN_COOLDOWN() view returns (uint256)",
]);

/** Mirrors HandleRegistry.isValid: 3-32 of [a-z0-9-], no leading/trailing/double hyphen. */
export function isValidHandle(h: string): boolean {
  return /^[a-z0-9-]{3,32}$/.test(h) && !h.startsWith("-") && !h.endsWith("-") && !h.includes("--");
}
