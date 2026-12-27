import { parseAbi } from "viem";

export const memberAbi = parseAbi([
  "function addMember(address member)",
  "function isMember(address member) view returns (bool)",
  "function sarrafOf(address member) view returns (address)",
]);
export const kycAbi = parseAbi([
  "function attest(address member, uint8 tier)",
  "function tierOf(address member) view returns (uint8)",
]);
export const recoveryAbi = parseAbi([
  "function initiate(address account, bytes32 x, bytes32 y)",
  "function cancel(address account)",
  "function execute(address account) returns (bool done)",
  "function recovererOf(address account) view returns (address)",
  "function requestOf(address account) view returns ((bytes32 x, bytes32 y, uint64 readyAt, address initiatedBy, uint64 cursor, bool started))",
]);
export const guardAbi = parseAbi([
  "function maintainer() view returns (address)",
  "function paused() view returns (bool)",
  "function pausedUntil() view returns (uint64)",
  "function defaultWalletCap() view returns (uint256)",
  "function defaultSarrafCap() view returns (uint256)",
  "function walletCapOf(address account) view returns (uint256)",
  "function sarrafCapOf(address sarraf) view returns (uint256)",
  "function setDefaultWalletCap(uint256 cap)",
  "function setDefaultSarrafCap(uint256 cap)",
  "function setWalletCap(address account, uint256 cap)",
  "function setSarrafCap(address sarraf, uint256 cap)",
  "function pause()",
  "function unpause()",
  "function issuanceFeeBps() view returns (uint256)",
  "function lowerIssuanceFee(uint256 bps)",
  "function raiseIssuanceFee(uint256 bps)",
  "function pendingFeeBps() view returns (uint256)",
  "function pendingFeeAt() view returns (uint64)",
]);
export const poolAbi = parseAbi([
  "function backingOf(address sarraf) view returns (uint256)",
  "function outstandingOf(address sarraf) view returns (uint256)",
  "function deposit(uint256 usdtAmount)",
  "function redeem(address sarraf, uint256 amount)",
  "function issue(address to, uint256 amount)",
  "function migrate(address fromSarraf, address toSarraf, uint256 amount)",
  "function FEE_BPS() view returns (uint256)",
  // A sarraf redeems its own tranche 24h after its last deposit at the earliest.
  "function lastDepositAt(address sarraf) view returns (uint64)",
]);
/** IouToken (ERC-1155): tranche id = uint256(uint160(sarraf)). */
export const iouAbi = parseAbi([
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function totalBalanceOf(address account) view returns (uint256)",
]);
export const trancheIdOf = (sarraf: `0x${string}`): bigint => BigInt(sarraf);
export const registryAbi = parseAbi([
  "function isCertified(address sarraf) view returns (bool)",
  "function twabOf(address sarraf) view returns (uint256)",
  "function floor() view returns (uint256)",
  "function lastEvaluatedAt(address sarraf) view returns (uint64)",
  "function TWAB_WINDOW() view returns (uint256)",
  "function MIN_ENTRY_TWAB() view returns (uint256)",
  "function MAX_FLOOR() view returns (uint256)",
  "function certifiedFloor() view returns (uint256)",
  "function scheduledFloor() view returns (uint256)",
  "function floorRaisedAt() view returns (uint64)",
  "function setFloor(uint256 newFloor)",
  "function isLive(address sarraf) view returns (bool)",
  "function isSuspended(address sarraf) view returns (bool)",
  "function suspendedFrom(address sarraf) view returns (uint64)",
  "function suspend(address sarraf, string reason)",
  "function unsuspend(address sarraf)",
  "function evaluate()",
  // Audit D-B
  "function evaluateFor(address sarraf)",
  "function lowStreak(address sarraf) view returns (uint8)",
  "function exitThreshold() view returns (uint256)",
  "function isAccepting(address sarraf) view returns (bool)",
  "function firstCertifiedAt(address sarraf) view returns (uint64)",
  "function setAccepting(bool accepting)",
]);
export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address who) view returns (uint256)",
]);
export const paymasterAbi = parseAbi(["function maintainerFund() view returns (uint256)"]);

/** CostTreasury: deposit charges and donations, run at cost. */
export const costTreasuryAbi = parseAbi([
  "function funds() view returns (uint256)",
  "function reserve() view returns (uint256)",
  "function monthlyCap() view returns (uint256)",
  "function withdrawnLast30Days() view returns (uint256)",
  "function totalWithdrawn() view returns (uint256)",
  "function totalDonated() view returns (uint256)",
  "function totalToCharity() view returns (uint256)",
  "function totalSacrificed() view returns (uint256)",
  "function gasCredit(address) view returns (uint256)",
  "function refill(address sarraf)",
]);
