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

export const feeTreasuryEvents = parseAbi([
  "event PayoutProposed(uint256 indexed id, address indexed to, uint256 amount, uint64 readyAt, string reason)",
  "event PayoutCancelled(uint256 indexed id)",
  "event PayoutExecuted(uint256 indexed id, address indexed to, uint256 amount)",
]);

export const protocolGuardEvents = parseAbi([
  "event DefaultWalletCapSet(uint256 cap)",
  "event DefaultSarrafCapSet(uint256 cap)",
  "event WalletCapSet(address indexed account, uint256 cap)",
  "event SarrafCapSet(address indexed sarraf, uint256 cap)",
  "event Paused(uint64 until)",
  "event Unpaused()",
  "event IssuanceFeeLowered(uint256 bps)",
]);

/** The issuance fee's live state (ReservePool + ProtocolGuard). */
export const issuanceViews = parseAbi([
  "function deployedAt() view returns (uint256)",
  "function totalIssued() view returns (uint256)",
  "function feeActivatedAt() view returns (uint64)",
  "function issuedBeforeFee(address) view returns (uint256)",
  "function isEarlyAdopter(address) view returns (bool)",
  "function isFeeExempt(address) view returns (bool)",
  "function issuanceFeeBps() view returns (uint256)",
]);
export const usdtBalanceView = parseAbi(["function balanceOf(address) view returns (uint256)"]);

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

export const insuranceFundViews = parseAbi([
  "function totalReserves() view returns (uint256)",
  "function overseeingShare() view returns (uint256)",
  "function maintenanceShare() view returns (uint256)",
]);
