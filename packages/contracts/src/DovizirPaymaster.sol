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
}

interface ICertification {
    function isCertified(address sarraf) external view returns (bool);
}

interface IRecoveryRequests {
    /// readyAt of the account's latest vetoable recovery request (0 = none).
    function vetoableReadyAt(address account) external view returns (uint64);
}

/// @title DovizirPaymaster — the maintainer sponsors every member's gas (v1)
/// @notice On-chain policy, no signing service. A UserOperation is sponsored
/// iff ALL of:
///   - every gas field and both fee fields are under fixed caps (bounds what
///     one op can extract: a submitter who sets fees above the real gas price
///     pockets the difference as the beneficiary);
///   - sender is a Dovizir member or a certified sarraf;
///   - every call goes to a protocol contract with zero ETH value, or to the
///     account itself for PASSKEY management only (adding a second device);
///     USDT is a target only for certified sarrafs (topping up backing);
///   - initCode (first use) deploys through the Coinbase Smart Wallet factory;
///   - the sender's and its sarraf's daily op budgets are not exhausted.
/// Exception — the recovery veto: an account with a pending recovery is
/// sponsored to cancel it whether or not it is still a member and whatever
/// its op quota, so a sarraf cannot block the veto by removing the member.
/// The veto has its own small budget PER REQUEST (CANCELS_PER_REQUEST,
/// reserved in validation like the quotas — review F1) and a tight call-gas
/// cap. Per request, not per day (audit 2026-12 A1): a cancel starved of call
/// gas reverts and leaves the request pending, so a per-day budget let a
/// sarraf park requests on accounts it controls and draw sponsored ops from
/// each one every day, forever, outside every quota. A new request (a
/// re-initiation) is a new budget; RecoveryModule rate-limits initiations.
///
/// Quotas are RESERVED in validation (v0.6 validates a whole bundle before
/// any postOp, so counting in postOp alone is bypassable) and the day rolls
/// in postOp: validation never reads the clock (ERC-7562 bans TIMESTAMP). An
/// op beyond today's budget is reserved against TOMORROW and returned with
/// validAfter = next midnight (the EntryPoint refuses it until then); the
/// tomorrow-budget is capped too, so even the first bundle after midnight is
/// bounded: on an idle account the stored day is stale, so its first bundle
/// may spend today's AND the "tomorrow" budget (≤ 2× quota); the postOp roll
/// then pins the day and later bundles get at most the quota. Must be staked (uses context, and its own storage for sarraf
/// budgets).
///
/// v1.1 courier mode (`courier` != 0): a relay of an offline-signed note is
/// sponsored ONLY when the sender IS the note's payee and the note is
/// statically well-formed; validation reads calldata only, never state a
/// third party can change (see _checkCourier). The note's
/// validity window becomes the op's validAfter/validUntil, so an expired or
/// premature note is refused by the EntryPoint before any gas is charged.
/// Every other call on the relay is refused, except a payer cancelling one of
/// its own unused notes. See docs/design/courier-mode.md.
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
    uint256 public constant CANCELS_PER_REQUEST = 3;
    /// Measured on a Celo fork through Alto 0.0.21 (PR #84, measure-gas.mjs):
    /// Alto estimates the veto's callGasLimit at ~95k and the app (sdk
    /// sponsor.ts) pads every estimate 15%, to ~110k, so the former 100k cap
    /// REFUSED the app's own veto ("gas over cap"). 150k fits the padded
    /// estimate with ~35% headroom; the veto path's drain bound
    /// (CANCELS_PER_REQUEST x MAX_INITIATIONS_PER_DAY ops) moves accordingly.
    uint256 public constant CANCEL_CALL_GAS = 150_000;
    bytes4 internal constant COURIER_RELAY = CourierRelay.relay.selector;
    bytes4 internal constant COURIER_CANCEL = CourierRelay.cancelAuthorization.selector;
    /// == CourierRelay.MAX_VALIDITY (pinned by test/VerifyCourier.t.sol).
    uint256 public constant COURIER_MAX_VALIDITY = 30 days;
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
    uint256 public constant COURIER_CALL_GAS = 600_000;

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

    IEntryPointV06 public immutable entryPoint;
    address public immutable owner;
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

    /// Protocol contracts a member's calls may target.
    mapping(address => bool) public isTarget;

    /// `count` ops reserved for `day`; `ahead` ops reserved for day + 1.
    struct Usage {
        uint64 day;
        uint64 count;
        uint64 ahead;
    }
    mapping(address => Usage) public usageOf; // per sender
    mapping(address => Usage) public sarrafUsageOf; // per sarraf
    /// Veto ops sponsored for the account's request with this readyAt.
    struct Veto {
        uint64 readyAt;
        uint64 count;
    }
    mapping(address => Veto) public vetoUsageOf;

    event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost);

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
                && op.callGasLimit <= _callGasCap(op.callData)
                && op.maxFeePerGas <= maxFeePerGas && op.maxPriorityFeePerGas <= maxPriorityFeePerGas,
            "Paymaster: gas over cap"
        );
        if (op.initCode.length != 0) {
            require(
                op.initCode.length >= 20 && address(bytes20(op.initCode[0:20])) == accountFactory,
                "Paymaster: unknown factory"
            );
        }

        // The recovery veto is always sponsored (no membership, no quota).
        uint64 readyAt = _pendingRecoveryCancel(op.sender, op.callData);
        if (readyAt != 0) {
            require(op.callGasLimit <= CANCEL_CALL_GAS, "Paymaster: gas over cap");
            Veto storage v = vetoUsageOf[op.sender];
            if (v.readyAt != readyAt) (v.readyAt, v.count) = (readyAt, 0);
            require(v.count < CANCELS_PER_REQUEST, "Paymaster: veto budget");
            v.count += 1;
            return (abi.encode(op.sender, address(0)), 0);
        }

        bool certified = sarrafs.isCertified(op.sender);
        require(certified || members.isMember(op.sender), "Paymaster: not a member");
        (uint48 notBefore, uint48 notAfter) = _checkCalls(op.sender, op.callData, certified);

        // A certified sarraf's own ops (the desk: issuing, approving members)
        // count once, against its sarraf budget; a member's count against its
        // own budget AND its sarraf's (bounds Sybil members).
        address sarraf = certified ? op.sender : members.sarrafOf(op.sender);
        (bool deferA, uint64 dayA) = certified ? (false, 0) : _reserve(usageOf[op.sender], opsPerDay);
        (bool deferB, uint64 dayB) = _reserve(sarrafUsageOf[sarraf], sarrafOpsPerDay);
        uint256 validAfter = notBefore;
        if (deferA || deferB) {
            // validAfter = next midnight after the budget's day; validUntil 0 =
            // no expiry. v0.6 layout: aggregator | validUntil<<160 | validAfter<<208.
            uint256 day = deferA && deferB ? (dayA > dayB ? dayA : dayB) : (deferA ? dayA : dayB);
            uint256 midnight = (day + 1) * 1 days;
            if (midnight > validAfter) validAfter = midnight;
        }
        // A courier note's window (notAfter) is kept even when deferred: a
        // note expiring before midnight is then simply never executed.
        validationData = (uint256(notAfter) << 160) | (validAfter << 208);
        context = abi.encode(op.sender, sarraf);
    }

    /// Rolls the day for sender and sarraf. Never reverts.
    function postOp(uint8, bytes calldata context, uint256 actualGasCost) external {
        require(msg.sender == address(entryPoint), "Paymaster: not entrypoint");
        (address sender, address sarraf) = abi.decode(context, (address, address));
        uint64 today = uint64(block.timestamp / 1 days);
        if (sarraf != address(0)) { // address(0): the veto path, budgeted per request
            if (sender != sarraf) _roll(usageOf[sender], today);
            _roll(sarrafUsageOf[sarraf], today);
        }
        emit Sponsored(sender, sarraf, actualGasCost);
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

    /// The op's callGasLimit cap. Exactly one call, execute(courier, 0,
    /// relay(...)), gets COURIER_CALL_GAS in place of maxCallGasLimit. A batch
    /// that contains a relay gets the LOWER of the two (verify #93: with the
    /// general cap above COURIER_CALL_GAS, as RC1's 1M is, wrapping one relay
    /// in executeBatch otherwise lifted it to the general cap, so a payer
    /// contract burning gas in isValidSignature cost more than the courier
    /// cap promises). Calldata only.
    function _callGasCap(bytes calldata callData) internal view returns (uint256) {
        if (address(courier) == address(0) || callData.length < 4) return maxCallGasLimit;
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
            return _isRelayCall(target, value, data) ? COURIER_CALL_GAS : maxCallGasLimit;
        }
        if (sel == EXECUTE_BATCH) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            for (uint256 i; i < calls.length; ++i) {
                if (_isRelayCall(calls[i].target, calls[i].value, calls[i].data)) {
                    return COURIER_CALL_GAS < maxCallGasLimit ? COURIER_CALL_GAS : maxCallGasLimit;
                }
            }
        }
        return maxCallGasLimit;
    }

    function _isRelayCall(address target, uint256 value, bytes memory data) internal view returns (bool) {
        return target == address(courier) && value == 0 && data.length >= 4 && bytes4(data) == COURIER_RELAY;
    }

    /// The readyAt of the request this op vetoes, or 0 if it is not a veto.
    function _pendingRecoveryCancel(address sender, bytes calldata callData) internal view returns (uint64) {
        if (callData.length < 4 || bytes4(callData[0:4]) != EXECUTE) return 0;
        (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
        if (target != address(recovery) || value != 0) return 0;
        if (keccak256(data) != keccak256(abi.encodeWithSelector(RECOVERY_CANCEL, sender))) return 0;
        return recovery.vetoableReadyAt(sender);
    }

    /// Returns the op's time window [notBefore, notAfter] (0 = unbounded)
    /// implied by any courier notes it relays: the intersection of theirs.
    function _checkCalls(address sender, bytes calldata callData, bool certified)
        internal
        view
        returns (uint48 notBefore, uint48 notAfter)
    {
        require(callData.length >= 4, "Paymaster: no call");
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
            (notBefore, notAfter) = _checkCall(sender, target, value, data, certified);
        } else if (sel == EXECUTE_BATCH) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            require(calls.length > 0, "Paymaster: empty batch");
            for (uint256 i; i < calls.length; ++i) {
                if (_isAddressOwnerAdd(sender, calls[i])) {
                    require(_provesBackupKey(calls, _argument(calls[i].data)), "Paymaster: target not allowed");
                    continue;
                }
                (uint48 a, uint48 b) = _checkCall(sender, calls[i].target, calls[i].value, calls[i].data, certified);
                if (a > notBefore) notBefore = a;
                if (b != 0 && (notAfter == 0 || b < notAfter)) notAfter = b;
            }
        } else {
            revert("Paymaster: unsupported call");
        }
        // A statically empty window can never execute: refuse it now rather
        // than reserve quota for it.
        require(notAfter == 0 || notBefore <= notAfter, "Paymaster: courier window");
    }

    function _isAddressOwnerAdd(address sender, Call memory c) internal pure returns (bool) {
        return c.target == sender && c.value == 0 && c.data.length == 36 && bytes4(c.data) == ADD_OWNER_ADDRESS;
    }

    /// An address owner is sponsored only when the same atomic batch registers
    /// it as a backup key, which makes the RecoveryModule check that the key
    /// itself signed for this account: so no contract (ERC-1271) owner and no
    /// stranger's address is added at the maintainer's cost (review F2).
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

    function _checkCall(address sender, address target, uint256 value, bytes memory data, bool certified)
        internal
        view
        returns (uint48, uint48)
    {
        require(value == 0, "Paymaster: value transfer");
        if (target == address(courier) && target != address(0)) return _checkCourier(sender, data);
        if (target == sender) {
            // Self-calls re-enter execute() as the account itself; allow ONLY
            // owner management, never a nested execute to anywhere.
            require(data.length >= 4, "Paymaster: target not allowed");
            bytes4 s = bytes4(data);
            require(
                // passkeys only: no sponsored address owners (review F2/F3)
                s == ADD_OWNER_PUBLIC_KEY || s == REMOVE_OWNER_AT_INDEX || s == REMOVE_LAST_OWNER,
                "Paymaster: target not allowed"
            );
            return (0, 0);
        }
        bool ok = isTarget[target] || (certified && target == usdt && usdt != address(0));
        require(ok, "Paymaster: target not allowed");
        return (0, 0);
    }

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
    function _checkCourier(address sender, bytes memory data) internal pure returns (uint48, uint48) {
        require(data.length >= 4, "Paymaster: courier call not allowed");
        bytes4 s = bytes4(data);
        if (s == COURIER_CANCEL) {
            abi.decode(_args(data), (bytes32)); // well-formed; the relay scopes it to msg.sender
            return (0, 0);
        }
        require(s == COURIER_RELAY, "Paymaster: courier call not allowed");
        (CourierRelay.Authorization memory a,) = abi.decode(_args(data), (CourierRelay.Authorization, bytes));
        require(a.to == sender, "Paymaster: courier payee must relay");
        require(a.from != sender && a.from != address(0) && a.amount != 0, "Paymaster: courier bad note");
        // relay() requires validAfter < now < validBefore; the EntryPoint
        // accepts validAfter <= now <= validUntil. validBefore >= validAfter + 2
        // keeps the window non-empty AND validUntil >= 1 (validUntil 0 means
        // "no expiry" to the EntryPoint — verify #87, V2).
        require(a.validAfter < type(uint48).max - 1, "Paymaster: courier window");
        require(a.validBefore >= a.validAfter + 2, "Paymaster: courier window");
        require(a.validBefore - a.validAfter <= COURIER_MAX_VALIDITY,"Paymaster: courier bad note");
        uint48 notBefore = uint48(a.validAfter + 1);
        uint48 notAfter = a.validBefore - 1 >= type(uint48).max ? type(uint48).max : uint48(a.validBefore - 1);
        return (notBefore, notAfter);
    }

    /// data[4:] as a fresh bytes (memory has no slices). Word-wise copy: a
    /// passkey note is ~1 KB and this runs in validation. Caller ensures
    /// data.length >= 4.
    function _args(bytes memory data) internal pure returns (bytes memory out) {
        assembly ("memory-safe") {
            let n := sub(mload(data), 4)
            out := mload(0x40)
            mstore(out, n)
            let src := add(data, 36)
            let dst := add(out, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 32) } { mstore(add(dst, i), mload(add(src, i))) }
            mstore(0x40, add(dst, and(add(n, 31), not(31))))
        }
    }

    // --------------------------------------------------- maintainer: funding

    modifier onlyOwner() {
        require(msg.sender == owner, "Paymaster: not owner");
        _;
    }

    function deposit() external payable {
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

    function withdrawTo(address payable to, uint256 amount) external onlyOwner {
        entryPoint.withdrawTo(to, amount);
    }

    function getDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }
}
