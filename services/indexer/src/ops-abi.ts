/**
 * Event + view ABIs for the v1 operations sources (GET /admin/ops). The SDK
 * ships only the M1 ABIs; these are transcribed from packages/contracts/src.
 */
import { parseAbi } from "viem";

export const recoveryModuleEvents = parseAbi([
  "event RecovererSet(address indexed account, address indexed sarraf)",
  "event RecoveryInitiated(address indexed account, address indexed sarraf, bytes32 x, bytes32 y, uint64 readyAt)",
  "event RecoveryCancelled(address indexed account)",
  "event RecoveryProgress(address indexed account, uint256 cursor, uint256 nextOwnerIndex)",
  "event RecoveryExecuted(address indexed account, bytes32 x, bytes32 y)",
  "event DovizirRecovererChanged(address indexed recoverer)",
  "event DovizirRecoverySet(address indexed account, bool on)",
  "event DovizirRecoveryInitiated(address indexed account, address indexed recoverer, bytes32 x, bytes32 y, uint64 readyAt)",
  "event DovizirRecoveryCancelled(address indexed account)",
  "event BackupKeySet(address indexed account, uint8 kind, address indexed key)",
]);

export const protocolGuardEvents = parseAbi([
  "event DefaultWalletCapSet(uint256 cap)",
  "event DefaultSarrafCapSet(uint256 cap)",
  "event WalletCapSet(address indexed account, uint256 cap)",
  "event SarrafCapSet(address indexed sarraf, uint256 cap)",
  "event Paused(uint64 until)",
  "event Unpaused()",
  "event IssuanceFeeLowered(uint256 bps)",
  "event RedeemFeeLowered(uint256 bps)",
  "event RedeemFeeRaiseScheduled(uint256 bps, uint64 effectiveAt)",
]);

/** The deposit charge's live state (ProtocolGuard + CostTreasury). */
export const issuanceViews = parseAbi([
  "function issuanceFeeBps() view returns (uint256)",
  "function funds() view returns (uint256)",
  "function totalGasCredit() view returns (uint256)",
  "function claimsDue() view returns (uint256)",
  "function approvedLastYear() view returns (uint256)",
  "function totalPaidForCosts() view returns (uint256)",
  "function totalDonated() view returns (uint256)",
  "function totalToCharity() view returns (uint256)",
  "function totalSacrificed() view returns (uint256)",
  "function redeemFeeBps() view returns (uint256)",
  "function totalRedeemFees() view returns (uint256)",
]);

export const paymasterEvents = parseAbi([
  "event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost)",
]);

/** EntryPoint v0.6. Synced with a topic filter: paymaster = ours. */
export const userOperationEvent = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
])[0];

export const entryPointViews = parseAbi([
  "function getDepositInfo(address account) view returns ((uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime) info)",
]);

export const paymasterViews = parseAbi(["function maintainerFund() view returns (uint256)"]);

/** Cost claims of the CostTreasury, for the maintainer app. */
export const costClaimViews = parseAbi([
  "struct Claim { uint64 filedAt; bool withdrawn; bool votable; uint32 standing; uint32 noStanding; uint256 amount; uint256 paid; uint256 no; uint256 totalBacking; bytes32 docHash; string link; string note; }",
  "function funds() view returns (uint256)",
  "function firstOpenClaim() view returns (uint256)",
  "function claimCount() view returns (uint256)",
  "function claimAt(uint256 id) view returns (Claim)",
  "function isRejected(uint256 id) view returns (bool)",
  "function VOTING_PERIOD() view returns (uint256)",
]);
