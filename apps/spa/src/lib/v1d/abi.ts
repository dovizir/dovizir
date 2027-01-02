import { parseAbi } from "viem";

export const memberAbi = parseAbi([
  // `level`: what the sarraf checked (1 the person, 2 also the shop).
  "function addMemberWithLevel(address member, uint8 level)",
  // A sarraf without a live certification: with the account's signed consent.
  "function addMemberWithConsent(address member, uint8 level, uint256 deadline, bytes signature)",
  "function removeMember(address member)",
  "function kycLevelOf(address member) view returns (uint8)",
  "function consentNonceOf(address account) view returns (uint256)",
  "function newSarrafGas() view returns (uint256)",
  "function setNewSarrafGas(uint256 amount)",
  "function MIN_NEW_SARRAF_BACKING() view returns (uint256)",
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
  "function redeemFeeBps() view returns (uint256)",
  "function lowerRedeemFee(uint256 bps)",
  "function raiseRedeemFee(uint256 bps)",
  "function pendingRedeemBps() view returns (uint256)",
  "function pendingRedeemAt() view returns (uint64)",
]);
export const poolAbi = parseAbi([
  "function backingOf(address sarraf) view returns (uint256)",
  "function outstandingOf(address sarraf) view returns (uint256)",
  "function deposit(uint256 usdtAmount)",
  "function redeem(address sarraf, uint256 amount)",
  "function issue(address to, uint256 amount)",
  "function migrate(address fromSarraf, address toSarraf, uint256 amount)",
  "function redeemFeeBps() view returns (uint256)",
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
  // The business check
  "function businessApprover() view returns (address)",
  "function setBusinessApprover(address approver)",
  "function businessApprovedAt(address sarraf) view returns (uint64)",
  "function approvalEndsAt(address sarraf) view returns (uint64)",
  "function approveBusiness(address sarraf)",
  "function withdrawBusinessApproval(address sarraf, string reason)",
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
export const paymasterAbi = parseAbi([
  "function maintainerFund() view returns (uint256)",
  // The maintainer's own balance and the EntryPoint stake
  "function maintainerUsdt() view returns (uint256)",
  "function getDeposit() view returns (uint256)",
  "function entryPoint() view returns (address)",
  "function topUpSwap() view returns (address)",
  "function setTopUpSwap(address swap)",
  "function deposit() payable",
  "function withdrawTo(address to, uint256 amount)",
  "function withdrawUsdt(address to)",
  "function addStake(uint32 unstakeDelaySec) payable",
  "function unlockStake()",
  "function withdrawStake(address to)",
  "function maxCostPerOp() view returns (uint256)",
]);

/** ERC-4337 v0.6 EntryPoint: what the paymaster holds and has staked. */
export const entryPointAbi = parseAbi([
  "function getDepositInfo(address account) view returns ((uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime))",
]);

/** The swap a provider must offer (DovizirTankSwap), as far as the app can check it. */
export const swapAbi = parseAbi([
  "function usdt() view returns (address)",
  "function quoteUsdtToCelo(uint256 usdtIn) view returns (uint256)",
]);

/** CostTreasury: deposit charges and donations, run at cost. */
export const costTreasuryAbi = parseAbi([
  "function funds() view returns (uint256)",
  "function reserve() view returns (uint256)",
  "function claimsDue() view returns (uint256)",
  "function approvedLastYear() view returns (uint256)",
  "function totalPaidForCosts() view returns (uint256)",
  "function claimCount() view returns (uint256)",
  "function claimAt(uint256) view returns ((uint64 filedAt, bool withdrawn, bool votable, uint32 standing, uint32 noStanding, uint256 amount, uint256 paid, uint256 no, uint256 totalBacking, bytes32 docHash, string link, string note))",
  "function isRejected(uint256) view returns (bool)",
  "function hasVoted(uint256, address) view returns (bool)",
  "function fileClaim(uint256 amount, bytes32 docHash, string link, string note) returns (uint256)",
  "function voteNo(uint256 id)",
  "function votingEnabled() view returns (bool)",
  "function enableVoting()",
  "function withdrawClaim(uint256 id)",
  "function payClaims()",
  "function totalDonated() view returns (uint256)",
  "function totalToCharity() view returns (uint256)",
  "function totalSacrificed() view returns (uint256)",
  "function totalRedeemFees() view returns (uint256)",
  "function gasCredit(address) view returns (uint256)",
  "function refill(address sarraf)",
  "function totalGasCredit() view returns (uint256)",
  "function totalOwed() view returns (uint256)",
  // The provider that buys CELO for the sarrafs' fee balances
  "function usdt() view returns (address)",
  "function swap() view returns (address)",
  "function currentSwap() view returns (address)",
  "function pendingSwap() view returns (address)",
  "function pendingSwapAt() view returns (uint64)",
  "function proposeSwap(address swap)",
  // Charity
  "function governor() view returns (address)",
  "function governorReplaced() view returns (bool)",
  "function charities() view returns ((address wallet, uint16 shareBps, string name)[])",
  "function pendingCharities() view returns ((address wallet, uint16 shareBps, string name)[])",
  "function pendingListAt() view returns (uint64)",
  "function proposeCharities(address[] wallets, uint16[] shareBps, string[] names)",
  "function replaceGovernor(address next)",
  "function distribute()",
  "function owed(address wallet) view returns (uint256)",
  "function claim(address wallet)",
  "function recordSacrifice(uint256 amount, string note)",
]);
