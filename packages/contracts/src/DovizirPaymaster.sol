// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {CourierRelay} from "./CourierRelay.sol";

/// ERC-4337 EntryPoint v0.6 types (Coinbase Smart Wallet v1.1 targets 0.6).
struct UserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    uint256 callGasLimit;
    uint256 verificationGasLimit;
    uint256 preVerificationGas;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    bytes paymasterAndData;
    bytes signature;
}

interface IEntryPointV06 {
    function depositTo(address account) external payable;
    function addStake(uint32 unstakeDelaySec) external payable;
    function unlockStake() external;
    function withdrawStake(address payable to) external;
    function withdrawTo(address payable to, uint256 amount) external;
    function balanceOf(address account) external view returns (uint256);
}

interface IMembership {
    function isMember(address account) external view returns (bool);
    function sarrafOf(address account) external view returns (address);
    function membershipEpochOf(address account) external view returns (uint256);
    function memberCount(address sarraf) external view returns (uint256);
}

interface ICertification {
    function isCertified(address sarraf) external view returns (bool);
    function isAccepting(address sarraf) external view returns (bool);
    function suspendedFrom(address sarraf) external view returns (uint64);
}

interface IRecoveryRequests {
    /// readyAt of the account's latest vetoable recovery request (0 = none).
    function vetoableReadyAt(address account) external view returns (uint64);
}

/// The backing token as the paymaster uses it (Tether's USDT on Celo).
interface IPaymasterToken {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

/// What a sponsored move is checked against.
interface IMovePool {
    function iou() external view returns (address);
}

interface IMoveToken {
    function balanceOf(address account, uint256 id) external view returns (uint256);
}

/// The replaceable USDT → CELO swap. `swap` pulls `usdtIn` from the caller and
/// must leave at least `minOut` of native CELO at `recipient`.
interface ITankSwap {
    function swap(uint256 usdtIn, uint256 minOut, address recipient) external returns (uint256);
}

// == CourierRelay.MAX_VALIDITY (pinned by test/VerifyCourier.t.sol).
uint256 constant _COURIER_MAX_VALIDITY = 30 days;
// See DovizirPaymaster.COURIER_CALL_GAS.
uint256 constant _COURIER_CALL_GAS = 600_000;

/// Courier policy. CALLDATA ONLY (verify #87, V1): validation must not read
/// state that anyone other than the op's sender can change. The payer's
/// approval and balance, the note's nonce (anyone may relay a note
/// directly), the payee's cap headroom and the payer's membership can all
/// be flipped by a third party between mempool admission and bundling; the
/// op then fails the bundler's second validation with AA33, which Alto
/// charges to THIS paymaster's reputation (one payer tx flips every queued
/// relay of its notes: throttle, then ban, of the only paymaster) or, in
/// the same block, reverts the whole handleOps. So:
///  - payee binding: the sender must be the note's payee (a member cannot
///    spend our gas couriering third-party notes; non-members are refused
///    above);
///  - static note checks: parties, non-zero amount, a non-empty window of
///    at most MAX_VALIDITY;
///  - time: returned as the op's window — the EntryPoint enforces it.
/// A doomed relay (double-spend loser, replay, cap, not opted in, pause,
/// bad signature) reverts in execution, bounded by the sender's and its
/// sarraf's daily quotas like any other reverting member call. The app
/// runs CourierRelay.preflight before it sends, so honest clients don't.
contract CourierPolicy {
    bytes4 internal constant EXECUTE = 0xb61d27f6; // execute(address,uint256,bytes)
    bytes4 internal constant EXECUTE_BATCH = 0x34fcd5be; // executeBatch((address,uint256,bytes)[])
    /// The callGasLimit cap for an op that relays one courier note.
    uint256 internal constant COURIER_CALL_GAS = _COURIER_CALL_GAS;

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    bytes4 internal constant COURIER_RELAY = CourierRelay.relay.selector;
    bytes4 internal constant COURIER_CANCEL = CourierRelay.cancelAuthorization.selector;

    function check(address sender, bytes calldata data) external pure returns (uint48, uint48) {
        require(data.length >= 4, "Paymaster: courier call not allowed");
        bytes4 s = bytes4(data);
        if (s == COURIER_CANCEL) {
            abi.decode(data[4:], (bytes32)); // well-formed; the relay scopes it to msg.sender
            return (0, 0);
        }
        require(s == COURIER_RELAY, "Paymaster: courier call not allowed");
        (CourierRelay.Authorization memory a,) = abi.decode(data[4:], (CourierRelay.Authorization, bytes));
        require(a.to == sender, "Paymaster: courier payee must relay");
        require(a.from != sender && a.from != address(0) && a.amount != 0, "Paymaster: courier bad note");
        // relay() requires validAfter < now < validBefore; the EntryPoint
        // accepts validAfter <= now <= validUntil. validBefore >= validAfter + 2
        // keeps the window non-empty AND validUntil >= 1 (validUntil 0 means
        // "no expiry" to the EntryPoint — verify #87, V2).
        require(a.validAfter < type(uint48).max - 1, "Paymaster: courier window");
        require(a.validBefore >= a.validAfter + 2, "Paymaster: courier window");
        require(a.validBefore - a.validAfter <= _COURIER_MAX_VALIDITY, "Paymaster: courier bad note");
        uint48 notBefore = uint48(a.validAfter + 1);
        uint48 notAfter = a.validBefore - 1 >= type(uint48).max ? type(uint48).max : uint48(a.validBefore - 1);
        return (notBefore, notAfter);
    }

    /// The op's callGasLimit cap. Exactly one call, execute(courier, 0,
    /// relay(...)), gets COURIER_CALL_GAS in place of maxCallGasLimit. A batch
    /// that contains a relay gets the LOWER of the two (verify #93: with the
    /// general cap above COURIER_CALL_GAS, as RC1's 1M is, wrapping one relay
    /// in executeBatch otherwise lifted it to the general cap, so a payer
    /// contract burning gas in isValidSignature cost more than the courier
    /// cap promises). Calldata only.
    function callGasCap(bytes calldata callData, address courier, uint256 maxCallGasLimit)
        external
        pure
        returns (uint256)
    {
        if (callData.length < 4) return maxCallGasLimit;
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
            return _isRelayCall(courier, target, value, data) ? COURIER_CALL_GAS : maxCallGasLimit;
        }
        if (sel == EXECUTE_BATCH) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            for (uint256 i; i < calls.length; ++i) {
                if (_isRelayCall(courier, calls[i].target, calls[i].value, calls[i].data)) {
                    return COURIER_CALL_GAS < maxCallGasLimit ? COURIER_CALL_GAS : maxCallGasLimit;
                }
            }
        }
        return maxCallGasLimit;
    }

    function _isRelayCall(address courier, address target, uint256 value, bytes memory data)
        internal
        pure
        returns (bool)
    {
        return target == courier && value == 0 && data.length >= 4 && bytes4(data) == COURIER_RELAY;
    }
}

/// @title DovizirPaymaster — each sarraf pays its own members' network fees (v1)
/// @notice On-chain policy, no signing service. Members pay nothing; the gas of
/// a member's UserOperation is charged, at actual cost, to its sarraf's TANK (a
/// CELO balance held by this contract inside its EntryPoint deposit).
///
/// A UserOperation is sponsored iff ALL of:
///   - every gas field and both fee fields are under fixed caps (bounds what
///     one op can extract: a submitter who sets fees above the real gas price
///     pockets the difference as the beneficiary);
///   - sender is a member, a certified sarraf, or an account whose own tank
///     covers the op (a desk before certification, or after losing it; a
///     member holding its own tank pays for itself too);
///   - every call goes to a protocol contract with zero value, or to the
///     account itself for owner management (adding a second device); USDT, the
///     tank withdrawal and the CELO sale are for desks only;
///   - initCode (first use) deploys through the Coinbase Smart Wallet factory;
///   - the sender's and its sarraf's daily op budgets are not exhausted;
///   - the paying tank covers `maxCost`. It is RESERVED in validation and the
///     unused part returned in postOp, so a bundle cannot overdraw a tank and a
///     sarraf cannot withdraw what is reserved.
///
/// LOCKED gas: the part of a deposit charge the {CostTreasury} turns into CELO
/// ({depositLocked}) sits in the same tank but cannot be withdrawn; it is spent
/// before the sarraf's own CELO. {RESERVE_PER_MEMBER} of it per member is held
/// back from ordinary ops, so account-security calls can still be paid from it
/// when the tank is otherwise empty (bounded like the maintainer's fallback).
///
/// Who else pays. The MAINTAINER's own balance ({maintainerFund}) pays only:
///   - the recovery veto: an account with a pending recovery is sponsored to
///     cancel it whether or not it is still a member and whatever its quota and
///     tank. Budgeted PER REQUEST (CANCELS_PER_REQUEST) with a tight call-gas
///     cap; RecoveryModule rate-limits new requests;
///   - other account-security calls ({_isSecurityCall}: owner keys, recovery
///     opt-in/out, backup keys, leaving the sarraf), ONLY when the sarraf's
///     tank cannot cover them (or the sarraf removed the member), so that a
///     sarraf cannot block them by running dry. Bounded per account for good
///     (SECURITY_OPS_PER_ACCOUNT) and per sarraf per day
///     (SECURITY_OPS_PER_DAY; all removed members share one such budget);
///   - a MOVE to another sarraf (one {ReservePool.migrate}, nothing else in
///     the op) that the ordinary path cannot pay: tank short, a daily quota
///     spent, or the account no longer a member. Checked before it is paid (the
///     hawala is there, the target takes it). A member's from its sarraf's tank
///     if that holds enough (locked reserve included), else the maintainer.
///     One per account per MOVE_COOLDOWN, MOVES_PER_DAY per sarraf, and
///     MAINTAINER_MOVES_PER_ACCOUNT for good when the maintainer pays. Anyone
///     may always pay their own gas.
///
/// Top-up with USDT ("fuel"). `paymasterAndData` = this address followed by
/// abi.encode({Fuel}), with an empty executeBatch as callData. Validation takes
/// the USDT from the account at once (EIP-3009, signed by the account), so the
/// gas is paid for BEFORE it is spent; postOp swaps it for CELO into the
/// sender's own tank and charges the op from the proceeds. It works with an
/// empty tank, no CELO and no certification. A failed swap returns the USDT,
/// less FUEL_FAIL_FEE if the sarraf's own free CELO cannot pay the gas. Note: the token reads
/// TIMESTAMP while checking the authorization, which strict ERC-7562 bundlers
/// forbid in validation; Dovizir runs its own bundler with those rules off.
/// Every other path keeps to ERC-7562.
///
/// Quotas are RESERVED in validation (v0.6 validates a whole bundle before
/// any postOp, so counting in postOp alone is bypassable) and the day rolls
/// in postOp: validation never reads the clock (ERC-7562 bans TIMESTAMP). An
/// op beyond today's budget is reserved against TOMORROW and returned with
/// validAfter = next midnight (the EntryPoint refuses it until then); the
/// tomorrow-budget is capped too, so even the first bundle after midnight is
/// bounded: on an idle account the stored day is stale, so its first bundle
/// may spend today's AND the "tomorrow" budget (≤ 2× quota); the postOp roll
/// then pins the day and later bundles get at most the quota. Must be staked.
///
/// v1.1 courier mode (`courier` != 0): a relay of an offline-signed note is
/// sponsored ONLY when the sender IS the note's payee and the note is
/// statically well-formed; the courier check reads calldata only, never state a
/// third party can change (see _checkCourier). The note's
/// validity window becomes the op's validAfter/validUntil, so an expired or
/// premature note is refused by the EntryPoint before any gas is charged.
/// Every other call on the relay is refused, except a payer cancelling one of
/// its own unused notes. See docs/design/courier-mode.md.
///
/// Who pays for a courier op: the same rule as every other member op, the tank
/// of the sender (the note's payee, or the payer cancelling its own note): its
/// sarraf's, or its own if that covers the op. A relay is not a security call,
/// so the maintainer never pays for one, even with an empty tank.
/// The shop escrow: is `callData` a deadline-bound step of a buyer, still inside
/// its budget, and whose judgment is it under (zero: not one).
interface IBuyerSteps {
    function takeBuyerStep(address who, bytes calldata callData) external returns (address judge);
}

contract DovizirPaymaster {
    bytes4 internal constant EXECUTE = 0xb61d27f6; // execute(address,uint256,bytes)
    bytes4 internal constant EXECUTE_BATCH = 0x34fcd5be; // executeBatch((address,uint256,bytes)[])
    // Owner management on Coinbase Smart Wallet — the only self-calls sponsored.
    bytes4 internal constant ADD_OWNER_PUBLIC_KEY = 0x29565e3b;
    // Address owners are sponsored only next to the backup-key proof.
    bytes4 internal constant ADD_OWNER_ADDRESS = 0x0f0f3f24; // addOwnerAddress(address)
    bytes4 internal constant SET_BACKUP_KEY = bytes4(keccak256("setBackupKey(uint8,address,bytes)"));
    bytes4 internal constant REMOVE_OWNER_AT_INDEX = 0x89625b57;
    bytes4 internal constant REMOVE_LAST_OWNER = 0xb8197367;
    bytes4 internal constant RECOVERY_CANCEL = 0x4c33fe94; // cancel(address)
    bytes4 internal constant SET_RECOVERER = bytes4(keccak256("setRecoverer(address)"));
    bytes4 internal constant SET_DOVIZIR_RECOVERY = bytes4(keccak256("setDovizirRecovery(bool)"));
    bytes4 internal constant LEAVE = bytes4(keccak256("leave(address)"));
    bytes4 internal constant MIGRATE = bytes4(keccak256("migrate(address,address,uint256)"));
    /// The desk calls on this contract and on the swap that may be sponsored.
    bytes4 internal constant WITHDRAW = bytes4(keccak256("withdraw(address,uint256)"));
    bytes4 internal constant SELL_CELO = bytes4(keccak256("sellCelo(uint256,address)"));

    uint256 public constant CANCELS_PER_REQUEST = 3;
    /// Measured on a Celo fork through Alto 0.0.21 (PR #84, measure-gas.mjs):
    /// Alto estimates the veto's callGasLimit at ~95k and the app (sdk
    /// sponsor.ts) pads every estimate 15%, to ~110k.
    uint256 public constant CANCEL_CALL_GAS = 150_000;
    bytes4 internal constant COURIER_RELAY = CourierRelay.relay.selector;
    /// == CourierRelay.MAX_VALIDITY (pinned by test/VerifyCourier.t.sol).
    uint256 public constant COURIER_MAX_VALIDITY = _COURIER_MAX_VALIDITY;
    /// The callGasLimit cap for an op that relays ONE courier note, in place
    /// of maxCallGasLimit (which may be lower or higher). Measured on a Celo
    /// mainnet fork (test_fork_measure_relayCallGas, 2026-12-25, 200 gwei base
    /// fee): the smallest CGL with which a payee's relay of a deployed passkey
    /// payer's note settles is 414k-460k (P-256 cost varies per signature),
    /// ~530k with the app's 15% pad; the whole op uses ~0.65M gas, ~0.13 CELO.
    /// 600k leaves ~13% over the worst padded sample. The cap is deliberately
    /// TIGHT: a courier relay is the one sponsored call whose failure
    /// validation cannot rule out (signature, balance and nonce are checked in
    /// execution, verify #87 V1), so this cap times the quota is the
    /// residual cost. A counterfactual (ERC-6492) payer does not fit and is
    /// not sponsored (~0.69M, ~0.79M padded): in production the payer's
    /// opt-in op already deployed it.
    uint256 public constant COURIER_CALL_GAS = _COURIER_CALL_GAS;
    /// Maintainer-paid security ops (tank cannot pay): per account, for good.
    uint256 public constant SECURITY_OPS_PER_ACCOUNT = 6;
    /// ...and per sarraf per day (removed members share the zero address).
    uint256 public constant SECURITY_OPS_PER_DAY = 20;
    uint256 public constant SECURITY_CALL_GAS = 300_000;
    /// A top-up runs no calls: nothing for a sender's own code to burn.
    uint256 public constant FUEL_CALL_GAS = 100_000;
    /// Smallest top-up, and what the maintainer keeps of one whose swap failed
    /// when the tank cannot pay its gas (USDT, 6 decimals).
    uint256 public constant MIN_FUEL_USDT = 2e6;
    uint256 public constant FUEL_FAIL_FEE = 500_000;
    /// postOp's gas limit is the op's verificationGasLimit: enough for a swap.
    uint256 public constant MIN_FUEL_VERIFICATION_GAS = 500_000;
    /// The smallest verificationGasLimit for any op, so postOp cannot starve.
    uint256 public constant MIN_VERIFICATION_GAS = 70_000;
    /// Gas postOp uses beyond what it measures itself: the EntryPoint's call
    /// with the context, the final bookkeeping and event. Measured on the real
    /// EntryPoint v0.6 at about 5k (PaymasterTankForkTest: charge ≥ spent),
    /// plus one write of {lockedOf}.
    uint256 public constant POSTOP_GAS = 16_000;
    /// Extra for the USDT refund on a failed swap.
    uint256 internal constant REFUND_GAS = 60_000;
    /// Kept back from the swap so a failure can always be settled.
    uint256 internal constant SETTLE_GAS = 160_000;

    /// A move paid outside the ordinary budgets: once per account in this time,
    /// and at most this many per sarraf per day (removed members share one).
    uint256 public constant MOVE_COOLDOWN = 1 days;
    uint256 public constant MOVES_PER_DAY = 20;
    /// Maintainer-paid moves per account, for good.
    uint256 public constant MAINTAINER_MOVES_PER_ACCOUNT = 6;
    /// The smallest move paid for outside the ordinary budgets (6 decimals).
    uint256 public constant MIN_MOVE_AMOUNT = 1e6;
    uint256 public constant MOVE_CALL_GAS = 500_000;
    /// postOp's limit is this field: the move budget's first writes need more.
    uint256 public constant MIN_MOVE_VERIFICATION_GAS = 100_000;

    uint8 internal constant PAY_TANK = 0;
    uint8 internal constant PAY_VETO = 1;
    uint8 internal constant PAY_SECURITY = 2;
    uint8 internal constant PAY_FUEL = 3;
    uint8 internal constant PAY_RESERVE = 4;
    /// Locked CELO held back per member for account security (about $0.10),
    /// and the most held back, so a long member list cannot freeze the rest.
    uint256 public constant RESERVE_PER_MEMBER = 2 ether;
    uint256 public constant MAX_RESERVE = 200 ether;

    struct Config {
        IEntryPointV06 entryPoint;
        address owner; // the maintainer
        address accountFactory;
        IMembership members;
        ICertification sarrafs;
        IRecoveryRequests recovery;
        address usdt;
        uint256 opsPerDay; // per sender
        uint256 sarrafOpsPerDay; // per sarraf, summed over its members + itself
        uint256 maxCostPerOp;
        uint256 maxPreVerificationGas;
        uint256 maxVerificationGasLimit;
        uint256 maxCallGasLimit;
        uint256 maxFeePerGas;
        uint256 maxPriorityFeePerGas;
        address courier; // v1.1 CourierRelay; zero = courier relays not sponsored
    }

    /// A USDT top-up carried in paymasterAndData (all of it signed by the
    /// account as part of the userOp hash).
    struct Fuel {
        uint256 usdtAmount;
        uint256 minCeloOut;
        uint256 validBefore;
        bytes32 nonce;
        bytes signature; // EIP-3009 ReceiveWithAuthorization, to this contract
    }

    struct Context {
        uint8 kind;
        address sender;
        address payer; // the sarraf whose tank pays (security: whose budget)
        uint256 reserved;
        uint256 maxFeePerGas;
        uint256 maxPriorityFeePerGas;
        uint256 usdtAmount;
        uint256 minCeloOut;
        bool move; // PAY_SECURITY / PAY_RESERVE on the move budget
        address bucket; // whose daily move budget
    }

    IEntryPointV06 public immutable entryPoint;
    address public immutable owner;
    address public immutable deployer;
    address public immutable accountFactory;
    IMembership public immutable members;
    ICertification public immutable sarrafs;
    IRecoveryRequests public immutable recovery;
    address public immutable usdt;
    uint256 public immutable opsPerDay;
    uint256 public immutable sarrafOpsPerDay;
    uint256 public immutable maxCostPerOp;
    uint256 public immutable maxPreVerificationGas;
    uint256 public immutable maxVerificationGasLimit;
    uint256 public immutable maxCallGasLimit;
    uint256 public immutable maxFeePerGas;
    uint256 public immutable maxPriorityFeePerGas;
    CourierRelay public immutable courier;
    /// The courier note check, its own contract so the paymaster stays under the
    /// code size limit. Created here; zero with courier off.
    CourierPolicy internal immutable courierPolicy;

    /// Protocol contracts a member's calls may target.
    mapping(address => bool) public isTarget;
    /// Set once; zero = no buyer steps to protect.
    address public shopEscrow;

    /// Each sarraf's free CELO (reservations already taken out).
    mapping(address => uint256) public tankOf;
    /// Of that, CELO bought with the sarraf's deposit charges: spendable on gas,
    /// never withdrawable.
    mapping(address => uint256) public lockedOf;
    /// The maintainer's free CELO: pays vetoes and security fallbacks, and
    /// floats a top-up's gas until its swap settles.
    uint256 public maintainerFund;
    /// USDT kept from failed top-ups whose gas the maintainer paid.
    uint256 public maintainerUsdt;
    /// USDT a failed top-up could not send back (claim with {claimUsdt}).
    mapping(address => uint256) public usdtOwed;
    /// The swap used by top-ups and tank withdrawals. Replaceable: pool
    /// liquidity can move. It cannot take a top-up below the account's signed
    /// minimum: the minimum is enforced here.
    address public topUpSwap;

    /// `count` ops reserved for `day`; `ahead` ops reserved for day + 1.
    struct Usage {
        uint64 day;
        uint64 count;
        uint64 ahead;
    }
    mapping(address => Usage) public usageOf; // per sender
    mapping(address => Usage) public sarrafUsageOf; // per sarraf
    mapping(address => Usage) public securityUsageOf; // maintainer-paid, per sarraf
    mapping(address => uint256) public securityOpsUsed; // maintainer-paid, per account
    mapping(address => Usage) public moveUsageOf; // moves, per sarraf
    /// From when an account may have its next move paid outside its budgets.
    mapping(address => uint256) public nextMoveAt;
    mapping(address => uint256) public maintainerMovesUsed; // per account
    mapping(address => bool) internal _movePending; // one per bundle
    /// Veto ops sponsored for the account's request with this readyAt.
    struct Veto {
        uint64 readyAt;
        uint64 count;
    }
    mapping(address => Veto) public vetoUsageOf;

    /// `payer` is the sarraf whose tank paid, or zero for the maintainer.
    event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost);
    event TankFunded(address indexed sarraf, address indexed from, uint256 amount);
    event TankWithdrawn(address indexed sarraf, address indexed to, uint256 amount);
    event FuelAdded(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount);
    event FuelFailed(address indexed sarraf, uint256 usdtKept);
    event TopUpSwapSet(address indexed swap);

    constructor(Config memory c, address[] memory targets) {
        require(
            address(c.entryPoint) != address(0) && c.owner != address(0) && c.accountFactory != address(0)
                && address(c.members) != address(0) && address(c.sarrafs) != address(0)
                && address(c.recovery) != address(0),
            "Paymaster: zero address"
        );
        require(c.opsPerDay > 0 && c.sarrafOpsPerDay > 0, "Paymaster: zero quota");
        entryPoint = c.entryPoint;
        owner = c.owner;
        deployer = msg.sender;
        accountFactory = c.accountFactory;
        members = c.members;
        sarrafs = c.sarrafs;
        recovery = c.recovery;
        usdt = c.usdt;
        opsPerDay = c.opsPerDay;
        sarrafOpsPerDay = c.sarrafOpsPerDay;
        maxCostPerOp = c.maxCostPerOp;
        maxPreVerificationGas = c.maxPreVerificationGas;
        maxVerificationGasLimit = c.maxVerificationGasLimit;
        maxCallGasLimit = c.maxCallGasLimit;
        maxFeePerGas = c.maxFeePerGas;
        maxPriorityFeePerGas = c.maxPriorityFeePerGas;
        courier = CourierRelay(c.courier);
        courierPolicy = c.courier == address(0) ? CourierPolicy(address(0)) : new CourierPolicy();
        for (uint256 i; i < targets.length; ++i) {
            // The relay is never a plain target: its calls take the courier path only.
            require(
                targets[i] != address(0) && targets[i] != c.usdt && targets[i] != c.courier, "Paymaster: bad target"
            );
            isTarget[targets[i]] = true;
        }
    }

    // ------------------------------------------------------- EntryPoint hooks

    function validatePaymasterUserOp(UserOperation calldata op, bytes32, uint256 maxCost)
        external
        returns (bytes memory context, uint256 validationData)
    {
        require(msg.sender == address(entryPoint), "Paymaster: not entrypoint");
        require(maxCost <= maxCostPerOp, "Paymaster: too expensive");
        require(
            op.preVerificationGas <= maxPreVerificationGas && op.verificationGasLimit <= maxVerificationGasLimit
                && op.callGasLimit <= (address(courier) == address(0) ? maxCallGasLimit : _callGasCap(op.callData))
                && op.maxFeePerGas <= maxFeePerGas && op.maxPriorityFeePerGas <= maxPriorityFeePerGas,
            "Paymaster: gas over cap"
        );
        require(op.verificationGasLimit >= MIN_VERIFICATION_GAS, "Paymaster: verification gas too low");
        if (op.initCode.length != 0) {
            require(
                op.initCode.length >= 20 && address(bytes20(op.initCode[0:20])) == accountFactory,
                "Paymaster: unknown factory"
            );
        }

        Context memory c;
        c.sender = op.sender;
        c.reserved = maxCost;
        c.maxFeePerGas = op.maxFeePerGas;
        c.maxPriorityFeePerGas = op.maxPriorityFeePerGas;

        if (op.paymasterAndData.length > 20) {
            validationData = _takeFuel(op, c);
        } else {
            validationData = _sponsor(op, c);
        }
        context = abi.encode(c);
    }

    /// The tank, veto and security paths.
    function _sponsor(UserOperation calldata op, Context memory c) internal returns (uint256) {
        // The recovery veto is always sponsored (no membership, quota or tank).
        uint64 readyAt = _pendingRecoveryCancel(op.sender, op.callData);
        if (readyAt != 0) {
            require(op.callGasLimit <= CANCEL_CALL_GAS, "Paymaster: gas over cap");
            Veto storage v = vetoUsageOf[op.sender];
            if (v.readyAt != readyAt) (v.readyAt, v.count) = (readyAt, 0);
            require(v.count < CANCELS_PER_REQUEST, "Paymaster: veto budget");
            v.count += 1;
            _reserveFund(c.reserved);
            c.kind = PAY_VETO;
            return 0;
        }

        bool certified = sarrafs.isCertified(op.sender);
        if (!certified && _buyerStepNeeded(op, c)) return 0;
        // An account whose OWN tank covers the op pays for itself, member or
        // not: any certified sarraf can add a free address without its consent,
        // which must not cut it off from its own money.
        bool member = !certified && tankOf[op.sender] < c.reserved && members.isMember(op.sender);
        // Removed (or gone) members keep only the bounded security calls,
        // unless they hold a tank of their own.
        if (!certified && !member && tankOf[op.sender] < c.reserved) {
            require(members.membershipEpochOf(op.sender) != 0, "Paymaster: not a member");
            if (_onlyMoves(op.callData)) return _move(op, c, address(0));
            return _security(op, c, address(0), false);
        }
        // A courier note's validity window (0 = unbounded) is the op's window.
        (uint48 notBefore, uint48 notAfter) = _checkCalls(op.sender, op.callData, !member);

        // A desk pays for itself; a member's sarraf pays for the member.
        c.payer = member ? members.sarrafOf(op.sender) : op.sender;
        bool short = spendable(c.payer) < c.reserved;
        // A member's move must not wait for a tank or a quota a sarraf can use up.
        if (
            member
                && (short || usageOf[op.sender].count >= opsPerDay || sarrafUsageOf[c.payer].count >= sarrafOpsPerDay)
                && _onlyMoves(op.callData)
        ) return _move(op, c, c.payer);
        if (short) {
            require(member, "Paymaster: tank empty");
            return _security(op, c, c.payer, true);
        }
        tankOf[c.payer] -= c.reserved;
        c.kind = PAY_TANK;

        // A desk's own ops count once, against its sarraf budget; a member's
        // count against its own budget AND its sarraf's (bounds Sybil members).
        (bool deferA, uint64 dayA) = member ? _reserve(usageOf[op.sender], opsPerDay) : (false, uint64(0));
        (bool deferB, uint64 dayB) = _reserve(sarrafUsageOf[c.payer], sarrafOpsPerDay);
        uint256 validAfter = notBefore;
        if (deferA || deferB) {
            // validAfter = next midnight after the budget's day.
            uint256 day = deferA && deferB ? (dayA > dayB ? dayA : dayB) : (deferA ? dayA : dayB);
            uint256 midnight = (day + 1) * 1 days;
            if (midnight > validAfter) validAfter = midnight;
        }
        // v0.6 layout: aggregator | validUntil<<160 | validAfter<<208. A note's
        // notAfter is kept even when deferred: a note expiring before midnight
        // is then simply never executed.
        return (uint256(notAfter) << 160) | (validAfter << 208);
    }

    /// Account security the ordinary tank cannot pay: from the sarraf's locked
    /// reserve, else from the maintainer.
    function _security(UserOperation calldata op, Context memory c, address sarraf, bool member)
        internal
        returns (uint256)
    {
        require(
            _onlySecurityCalls(op.sender, op.callData, member),
            member ? "Paymaster: tank empty" : "Paymaster: not a member"
        );
        require(op.callGasLimit <= SECURITY_CALL_GAS, "Paymaster: gas over cap");
        require(securityOpsUsed[op.sender] < SECURITY_OPS_PER_ACCOUNT, "Paymaster: tank empty");
        securityOpsUsed[op.sender] += 1;
        _fallbackPay(c, sarraf);
        (bool deferred, uint64 day) = _reserve(securityUsageOf[sarraf], SECURITY_OPS_PER_DAY);
        return deferred ? _notBefore(day) : 0;
    }

    /// Whether the op does nothing but one move to another sarraf.
    function _onlyMoves(bytes calldata callData) internal view returns (bool) {
        if (callData.length < 4) return false;
        bytes4 sel = bytes4(callData[0:4]);
        if (sel != EXECUTE && sel != EXECUTE_BATCH) return false;
        Call[] memory calls = _calls(callData);
        // Only the pool, among the targets, has this selector.
        return calls.length == 1 && calls[0].value == 0 && isTarget[calls[0].target] && bytes4(calls[0].data) == MIGRATE
            && calls[0].data.length == 100;
    }

    /// The move must be one that can happen: the sender holds the amount and
    /// the target takes moves. No clock is read (ERC-7562), so backing and a
    /// suspension in force are left to the call; an announced suspension is
    /// refused here.
    function _checkMove(address sender, bytes calldata callData) internal view returns (address from) {
        Call memory call_ = _calls(callData)[0];
        bytes memory d = call_.data;
        address to;
        uint256 amount;
        assembly {
            from := mload(add(d, 36))
            to := mload(add(d, 68))
            amount := mload(add(d, 100))
        }
        require(
            from != to && amount >= MIN_MOVE_AMOUNT
                && IMoveToken(IMovePool(call_.target).iou()).balanceOf(sender, uint256(uint160(from))) >= amount
                && sarrafs.isCertified(to) && sarrafs.isAccepting(to) && sarrafs.suspendedFrom(to) == 0,
            "Paymaster: move cannot happen"
        );
    }

    /// A move on its own budget. No clock in validation: the cooldown is the
    /// op's validAfter. `sarraf` pays if it can (zero: the maintainer).
    function _move(UserOperation calldata op, Context memory c, address sarraf) internal returns (uint256) {
        require(op.callGasLimit <= MOVE_CALL_GAS, "Paymaster: gas over cap");
        require(op.verificationGasLimit >= MIN_MOVE_VERIFICATION_GAS, "Paymaster: verification gas too low");
        require(!_movePending[op.sender], "Paymaster: move pending");
        address from = _checkMove(op.sender, op.callData);
        _movePending[op.sender] = true;
        _fallbackPay(c, sarraf);
        if (c.kind == PAY_SECURITY) {
            require(maintainerMovesUsed[op.sender] < MAINTAINER_MOVES_PER_ACCOUNT, "Paymaster: move limit");
            maintainerMovesUsed[op.sender] += 1;
        }
        c.move = true;
        // Accounts that are nobody's member count against the sarraf they leave.
        c.bucket = sarraf != address(0) ? sarraf : from;
        (bool deferred, uint64 day) = _reserve(moveUsageOf[c.bucket], MOVES_PER_DAY);
        uint256 after_ = nextMoveAt[op.sender];
        if (deferred && (day + uint256(1)) * 1 days > after_) after_ = (day + uint256(1)) * 1 days;
        return after_ << 208;
    }

    /// Reserve from the sarraf's tank (locked reserve included), else from the maintainer.
    function _fallbackPay(Context memory c, address sarraf) internal {
        if (sarraf != address(0) && tankOf[sarraf] >= c.reserved) {
            tankOf[sarraf] -= c.reserved;
            c.kind = PAY_RESERVE;
        } else {
            _reserveFund(c.reserved);
            c.kind = PAY_SECURITY;
        }
        c.payer = sarraf;
    }

    /// A shop-escrow buyer must be able to report, dispute and appeal in time
    /// even when its sarraf (who may be the judge) removed it, emptied the tank
    /// or used up the day's quota. Only when the ordinary path cannot pay; the
    /// escrow keeps the budget. Paid by the judging sarraf, else the maintainer.
    function _buyerStepNeeded(UserOperation calldata op, Context memory c) internal returns (bool) {
        address escrow = shopEscrow;
        if (escrow == address(0) || tankOf[op.sender] >= c.reserved) return false;
        address payer = members.isMember(op.sender) ? members.sarrafOf(op.sender) : address(0);
        if (
            payer != address(0) && spendable(payer) >= c.reserved && usageOf[op.sender].count < opsPerDay
                && sarrafUsageOf[payer].count < sarrafOpsPerDay
        ) return false;
        address judge = IBuyerSteps(escrow).takeBuyerStep(op.sender, op.callData);
        if (judge == address(0)) return false;
        require(op.callGasLimit <= SECURITY_CALL_GAS, "Paymaster: gas over cap");
        _fallbackPay(c, judge);
        return true;
    }

    /// validAfter = next midnight after the budget's day; validUntil 0 = no
    /// expiry. v0.6 layout: aggregator | validUntil<<160 | validAfter<<208.
    function _notBefore(uint256 day) internal pure returns (uint256) {
        return ((day + 1) * 1 days) << 208;
    }

    function _reserveFund(uint256 amount) internal {
        require(maintainerFund >= amount, "Paymaster: maintainer fund empty");
        maintainerFund -= amount;
    }

    /// Take a top-up's USDT in validation: the gas is covered before it is used.
    /// Returns validationData: the token reads the clock while checking the
    /// authorization, so the bundler must be told when the op expires.
    function _takeFuel(UserOperation calldata op, Context memory c) internal returns (uint256) {
        require(topUpSwap != address(0) && usdt != address(0), "Paymaster: top-up off");
        // No calls: nothing the account does can touch the money or the tank.
        require(
            op.callData.length == 68 && bytes4(op.callData[0:4]) == EXECUTE_BATCH
                && bytes32(op.callData[4:36]) == bytes32(uint256(32)) && bytes32(op.callData[36:68]) == bytes32(0),
            "Paymaster: top-up takes no calls"
        );
        require(op.callGasLimit <= FUEL_CALL_GAS, "Paymaster: gas over cap");
        Fuel memory f = abi.decode(op.paymasterAndData[20:], (Fuel));
        require(f.usdtAmount >= MIN_FUEL_USDT, "Paymaster: top-up too small");
        require(f.minCeloOut >= c.reserved, "Paymaster: minimum below gas");
        require(op.verificationGasLimit >= MIN_FUEL_VERIFICATION_GAS, "Paymaster: verification gas too low");
        _reserveFund(c.reserved);
        c.kind = PAY_FUEL;
        c.payer = op.sender;
        c.usdtAmount = f.usdtAmount;
        c.minCeloOut = f.minCeloOut;

        IPaymasterToken token = IPaymasterToken(usdt);
        uint256 before = token.balanceOf(address(this));
        token.receiveWithAuthorization(
            op.sender, address(this), f.usdtAmount, 0, f.validBefore, f.nonce, f.signature
        );
        require(token.balanceOf(address(this)) - before == f.usdtAmount, "Paymaster: top-up not received");
        // v0.6 validUntil (0 = no expiry); the token needs timestamp < validBefore.
        return f.validBefore > type(uint48).max ? 0 : (f.validBefore - 1) << 160;
    }

    /// Charges the payer at actual cost and rolls the budget days. Never reverts.
    function postOp(uint8 mode, bytes calldata context, uint256 actualGasCost) external {
        uint256 gasStart = gasleft();
        require(msg.sender == address(entryPoint), "Paymaster: not entrypoint");
        Context memory c = abi.decode(context, (Context));
        if (c.kind == PAY_FUEL) {
            _settleFuel(mode, c, gasStart, actualGasCost);
            return;
        }

        uint64 today = uint64(block.timestamp / 1 days);
        if (c.kind == PAY_TANK) {
            if (c.sender != c.payer) _roll(usageOf[c.sender], today);
            _roll(sarrafUsageOf[c.payer], today);
        } else if (c.move) {
            _roll(moveUsageOf[c.bucket], today);
            nextMoveAt[c.sender] = block.timestamp + MOVE_COOLDOWN;
            _movePending[c.sender] = false;
        } else if (c.kind == PAY_SECURITY || c.kind == PAY_RESERVE) {
            _roll(securityUsageOf[c.payer], today);
        }
        bool tanked = c.kind == PAY_TANK || c.kind == PAY_RESERVE;
        // Read BEFORE the cost is measured, so those reads are in it.
        (uint256 locked, uint256 open) = tanked ? _openLocked(c.payer, c.kind == PAY_RESERVE) : (0, 0);
        uint256 cost = _cost(c, gasStart, actualGasCost, POSTOP_GAS);
        if (tanked) {
            if (open != 0) lockedOf[c.payer] = locked - (cost < open ? cost : open);
            tankOf[c.payer] += c.reserved - cost;
            emit Sponsored(c.sender, c.payer, cost);
        } else {
            maintainerFund += c.reserved - cost;
            emit Sponsored(c.sender, address(0), cost);
        }
    }

    /// What the EntryPoint will take from our deposit for this op, at the op's
    /// own gas price (the EntryPoint's formula), never above the reservation.
    function _cost(Context memory c, uint256 gasStart, uint256 actualGasCost, uint256 extra)
        internal
        view
        returns (uint256 cost)
    {
        uint256 price = c.maxFeePerGas;
        if (price != c.maxPriorityFeePerGas && c.maxPriorityFeePerGas + block.basefee < price) {
            price = c.maxPriorityFeePerGas + block.basefee;
        }
        cost = actualGasCost + (gasStart - gasleft() + extra) * price;
        if (cost > c.reserved) cost = c.reserved;
    }

    function _settleFuel(uint8 mode, Context memory c, uint256 gasStart, uint256 actualGasCost) internal {
        uint256 got;
        // mode 2 = postOpReverted: our first postOp failed; do not swap again.
        if (mode != 2 && gasleft() > SETTLE_GAS) {
            try this.swapFuel{gas: gasleft() - SETTLE_GAS}(c.usdtAmount, c.minCeloOut) returns (uint256 amount) {
                got = amount;
            } catch {}
        }
        address sarraf = c.sender;
        maintainerFund += c.reserved;
        // Written BEFORE the cost is measured: a new tank's first write is 22k
        // gas the measurement must include.
        uint256 tank = tankOf[sarraf] + got;
        if (got != 0) tankOf[sarraf] = tank;
        (uint256 locked, uint256 open) = _openLocked(sarraf, false);
        // A FAILED top-up costs nothing and has no quota, so it may only spend
        // the sarraf's own free CELO, never the locked part.
        uint256 free = tank > locked ? tank - locked : 0;
        uint256 cost = _cost(c, gasStart, actualGasCost, got == 0 ? POSTOP_GAS + REFUND_GAS : POSTOP_GAS);
        uint256 kept;
        // A swap that worked always covers it: got >= minCeloOut >= maxCost >= cost.
        if (got != 0 || free >= cost) {
            if (got != 0 && open != 0) lockedOf[sarraf] = locked - (cost < open ? cost : open);
            tankOf[sarraf] = tank - cost;
            emit Sponsored(c.sender, sarraf, cost);
        } else {
            maintainerFund -= cost;
            kept = FUEL_FAIL_FEE;
            maintainerUsdt += kept;
            emit Sponsored(c.sender, address(0), cost);
        }
        if (got != 0) {
            emit FuelAdded(sarraf, c.usdtAmount, got);
        } else {
            emit FuelFailed(sarraf, kept);
            _refund(sarraf, c.usdtAmount - kept);
        }
    }

    /// postOp's own call, so that any failure undoes the whole swap.
    function swapFuel(uint256 usdtAmount, uint256 minCeloOut) external returns (uint256 got) {
        require(msg.sender == address(this), "Paymaster: internal");
        address swap = topUpSwap;
        uint256 before = address(this).balance;
        _approve(swap, usdtAmount);
        ITankSwap(swap).swap(usdtAmount, minCeloOut, address(this));
        _approve(swap, 0);
        got = address(this).balance - before;
        require(got >= minCeloOut && got > 0, "Paymaster: swap below minimum");
        entryPoint.depositTo{value: got}(address(this));
    }

    function _approve(address spender, uint256 amount) internal {
        require(IPaymasterToken(usdt).approve(spender, amount), "Paymaster: approve failed");
    }

    /// A refund the token refuses (a blocked account) is kept for {claimUsdt}.
    function _refund(address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = usdt.call(abi.encodeCall(IPaymasterToken.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) usdtOwed[to] += amount;
    }

    /// Reserve one op. Returns (deferred, budgetDay). Reverts when both
    /// today's and tomorrow's budgets are spent.
    function _reserve(Usage storage u, uint256 limit) internal returns (bool, uint64) {
        if (u.count < limit) {
            unchecked {
                u.count += 1;
            }
            return (false, u.day);
        }
        require(u.ahead < limit, "Paymaster: daily quota");
        unchecked {
            u.ahead += 1;
        }
        return (true, u.day);
    }

    /// First op seen on a new day: "ahead" reservations become today's. A
    /// deferred op only runs at/after its validAfter, which is never in the
    /// future of `today` — so whether the old day was yesterday or stale,
    /// those ops are today's and must be carried (review: dropping them on a
    /// stale roll let an idle account spend 3× the quota on its first day).
    function _roll(Usage storage u, uint64 today) internal {
        if (u.day == today) return;
        u.count = u.ahead;
        u.ahead = 0;
        u.day = today;
    }

    // ----------------------------------------------------------- call policy

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    function _callGasCap(bytes calldata callData) internal view returns (uint256) {
        return courierPolicy.callGasCap(callData, address(courier), maxCallGasLimit);
    }

    /// The readyAt of the request this op vetoes, or 0 if it is not a veto.
    function _pendingRecoveryCancel(address sender, bytes calldata callData) internal view returns (uint64) {
        if (callData.length < 4 || bytes4(callData[0:4]) != EXECUTE) return 0;
        (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
        if (target != address(recovery) || value != 0) return 0;
        if (keccak256(data) != keccak256(abi.encodeWithSelector(RECOVERY_CANCEL, sender))) return 0;
        return recovery.vetoableReadyAt(sender);
    }

    /// The account's calls, from execute or executeBatch.
    function _calls(bytes calldata callData) internal pure returns (Call[] memory calls) {
        require(callData.length >= 4, "Paymaster: no call");
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            calls = new Call[](1);
            (calls[0].target, calls[0].value, calls[0].data) =
                abi.decode(callData[4:], (address, uint256, bytes));
        } else if (sel == EXECUTE_BATCH) {
            calls = abi.decode(callData[4:], (Call[]));
            require(calls.length > 0, "Paymaster: empty batch");
        } else {
            revert("Paymaster: unsupported call");
        }
    }

    /// Returns the op's time window [notBefore, notAfter] (0 = unbounded)
    /// implied by any courier notes it relays: the intersection of theirs.
    function _checkCalls(address sender, bytes calldata callData, bool desk)
        internal
        view
        returns (uint48 notBefore, uint48 notAfter)
    {
        Call[] memory calls = _calls(callData);
        // A single execute never carries its own backup-key proof.
        bool batch = bytes4(callData[0:4]) == EXECUTE_BATCH;
        for (uint256 i; i < calls.length; ++i) {
            if (batch && _isAddressOwnerAdd(sender, calls[i])) {
                require(_provesBackupKey(calls, _argument(calls[i].data)), "Paymaster: target not allowed");
            } else {
                (uint48 a, uint48 b) = _checkCall(sender, calls[i], desk);
                if (a > notBefore) notBefore = a;
                if (b != 0 && (notAfter == 0 || b < notAfter)) notAfter = b;
            }
        }
        // A statically empty window can never execute: refuse it now rather
        // than reserve quota for it.
        require(notAfter == 0 || notBefore <= notAfter, "Paymaster: courier window");
    }

    function _onlySecurityCalls(address sender, bytes calldata callData, bool member) internal view returns (bool) {
        Call[] memory calls = _calls(callData);
        if (calls.length > 4) return false;
        bool batch = bytes4(callData[0:4]) == EXECUTE_BATCH;
        for (uint256 i; i < calls.length; ++i) {
            if (!_isSecurityCall(sender, calls, i, batch)) return false;
            // Only a member can leave.
            if (!member && calls[i].target == address(members)) return false;
        }
        return true;
    }

    /// Keys, recovery choices and leaving: what a sarraf must not be able to
    /// block. None of it pays money to anyone. (Moving: {_move}.)
    function _isSecurityCall(address sender, Call[] memory calls, uint256 i, bool batch)
        internal
        view
        returns (bool)
    {
        Call memory c = calls[i];
        if (c.value != 0 || c.data.length < 4) return false;
        bytes4 s = bytes4(c.data);
        if (c.target == sender) {
            if (batch && _isAddressOwnerAdd(sender, c)) return _provesBackupKey(calls, _argument(c.data));
            return s == ADD_OWNER_PUBLIC_KEY || s == REMOVE_OWNER_AT_INDEX || s == REMOVE_LAST_OWNER;
        }
        if (c.target == address(recovery)) {
            if (s == RECOVERY_CANCEL) return c.data.length == 36 && _argument(c.data) == bytes32(uint256(uint160(sender)));
            return s == SET_RECOVERER || s == SET_DOVIZIR_RECOVERY || s == SET_BACKUP_KEY;
        }
        return c.target == address(members) && s == LEAVE;
    }

    function _isAddressOwnerAdd(address sender, Call memory c) internal pure returns (bool) {
        return c.target == sender && c.value == 0 && c.data.length == 36 && bytes4(c.data) == ADD_OWNER_ADDRESS;
    }

    /// An address owner is sponsored only when the same atomic batch registers
    /// it as a backup key, which makes the RecoveryModule check that the key
    /// itself signed for this account: so no contract (ERC-1271) owner and no
    /// stranger's address is added at the sponsor's cost (review F2).
    function _provesBackupKey(Call[] memory calls, bytes32 key) internal view returns (bool) {
        for (uint256 i; i < calls.length; ++i) {
            bytes memory d = calls[i].data;
            if (calls[i].target == address(recovery) && d.length >= 68 && bytes4(d) == SET_BACKUP_KEY) {
                bytes32 k;
                assembly {
                    k := mload(add(d, 68)) // skip length, selector and kind
                }
                if (k == key) return true;
            }
        }
        return false;
    }

    /// The first argument of a call.
    function _argument(bytes memory d) internal pure returns (bytes32 word) {
        assembly {
            word := mload(add(d, 36))
        }
    }

    function _checkCall(address sender, Call memory c, bool desk) internal view returns (uint48, uint48) {
        require(c.value == 0, "Paymaster: value transfer");
        if (c.target == address(courier) && c.target != address(0)) return courierPolicy.check(sender, c.data);
        if (c.target == sender) {
            // Self-calls re-enter execute() as the account itself; allow ONLY
            // owner management, never a nested execute to anywhere.
            require(c.data.length >= 4, "Paymaster: target not allowed");
            bytes4 s = bytes4(c.data);
            require(
                // passkeys only: no sponsored address owners (review F2/F3)
                s == ADD_OWNER_PUBLIC_KEY || s == REMOVE_OWNER_AT_INDEX || s == REMOVE_LAST_OWNER,
                "Paymaster: target not allowed"
            );
            return (0, 0);
        }
        if (isTarget[c.target]) return (0, 0);
        bool ok = desk && c.target != address(0)
            && (
                c.target == usdt || (c.target == address(this) && bytes4(c.data) == WITHDRAW)
                    || (c.target == topUpSwap && bytes4(c.data) == SELL_CELO)
            );
        require(ok, "Paymaster: target not allowed");
        return (0, 0);
    }

    // ------------------------------------------------------------- the tanks

    /// The locked CELO ordinary ops may not touch.
    function _held(address sarraf) internal view returns (uint256) {
        uint256 locked = lockedOf[sarraf];
        if (locked == 0) return 0;
        uint256 floor = members.memberCount(sarraf) * RESERVE_PER_MEMBER;
        if (floor > MAX_RESERVE) floor = MAX_RESERVE;
        return locked < floor ? locked : floor;
    }

    /// What an ordinary op can be charged to `sarraf`'s tank now.
    function spendable(address sarraf) public view returns (uint256) {
        uint256 tank = tankOf[sarraf];
        uint256 held = _held(sarraf);
        return tank > held ? tank - held : 0;
    }

    /// What `sarraf` may take out: never the locked part.
    function withdrawable(address sarraf) public view returns (uint256) {
        uint256 tank = tankOf[sarraf];
        uint256 locked = lockedOf[sarraf];
        return tank > locked ? tank - locked : 0;
    }

    /// The locked CELO this op is charged to first (all of it for a security op).
    function _openLocked(address sarraf, bool reserve) internal view returns (uint256 locked, uint256 open) {
        locked = lockedOf[sarraf];
        if (locked != 0) open = reserve ? locked : locked - _held(sarraf);
    }

    /// Add CELO that pays `sarraf`'s gas but can never be withdrawn.
    function depositLocked(address sarraf) external payable {
        lockedOf[sarraf] += msg.value;
        depositFor(sarraf);
    }


    /// Anyone may add CELO to any sarraf's tank.
    function depositFor(address sarraf) public payable {
        require(sarraf != address(0), "Paymaster: zero address");
        tankOf[sarraf] += msg.value;
        entryPoint.depositTo{value: msg.value}(address(this));
        emit TankFunded(sarraf, msg.sender, msg.value);
    }

    /// The sarraf takes its own unused CELO; type(uint256).max = all of it.
    /// What is reserved for ops in flight is already out of the tank.
    function withdraw(address payable to, uint256 amount) external {
        require(to != address(0), "Paymaster: zero address");
        if (amount == type(uint256).max) amount = withdrawable(msg.sender);
        require(amount <= withdrawable(msg.sender), "Paymaster: more than the tank");
        tankOf[msg.sender] -= amount;
        emit TankWithdrawn(msg.sender, to, amount);
        entryPoint.withdrawTo(to, amount);
    }

    /// USDT of a failed top-up that the token refused to send back.
    function claimUsdt(address to) external {
        uint256 amount = usdtOwed[msg.sender];
        usdtOwed[msg.sender] = 0;
        require(IPaymasterToken(usdt).transfer(to, amount), "Paymaster: transfer failed");
    }

    /// Native CELO reaches this contract only from the swap.
    receive() external payable {
        require(msg.sender == topUpSwap, "Paymaster: use depositFor");
    }

    // ------------------------------------------------------------ maintainer

    modifier onlyOwner() {
        require(msg.sender == owner, "Paymaster: not owner");
        _;
    }

    /// One-time wiring by the deployer (the swap needs this address first).
    function initTopUpSwap(address swap) external {
        require(msg.sender == deployer && topUpSwap == address(0), "Paymaster: not allowed");
        topUpSwap = swap;
        emit TopUpSwapSet(swap);
    }

    /// One-time wiring by the deployer.
    function initShopEscrow(address escrow) external {
        require(msg.sender == deployer && shopEscrow == address(0), "Paymaster: not allowed");
        shopEscrow = escrow;
    }

    function setTopUpSwap(address swap) external onlyOwner {
        topUpSwap = swap;
        emit TopUpSwapSet(swap);
    }

    /// Funds the maintainer's balance (vetoes, security, top-up float).
    function deposit() external payable {
        maintainerFund += msg.value;
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    function addStake(uint32 unstakeDelaySec) external payable onlyOwner {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    function unlockStake() external onlyOwner {
        entryPoint.unlockStake();
    }

    function withdrawStake(address payable to) external onlyOwner {
        entryPoint.withdrawStake(to);
    }

    /// The maintainer takes back its own balance — never a sarraf's tank.
    function withdrawTo(address payable to, uint256 amount) external onlyOwner {
        require(amount <= maintainerFund, "Paymaster: more than the fund");
        maintainerFund -= amount;
        entryPoint.withdrawTo(to, amount);
    }

    function withdrawUsdt(address to) external onlyOwner {
        uint256 amount = maintainerUsdt;
        maintainerUsdt = 0;
        require(IPaymasterToken(usdt).transfer(to, amount), "Paymaster: transfer failed");
    }

    /// The whole EntryPoint deposit: every tank plus the maintainer's balance.
    function getDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }
}
