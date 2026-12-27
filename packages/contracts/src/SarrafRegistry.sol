// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ISarrafRegistry} from "dovizir-acceptance/interfaces/IDovizir.sol";

interface IPoolGuard {
    function guard() external view returns (address);
}

interface IGuardMaintainer {
    function maintainer() external view returns (address);
}

/// @title SarrafRegistry — TWAB-based Sarraf certification with hysteresis
/// @notice Implements ISarrafRegistry:
///  - the certification minimum is a FIXED amount (5,000 USDT at deploy),
///    whatever other sarrafs hold, so a small sarraf is never shut out by a
///    large one;
///  - a sarraf's 7-day TWAB of pool backing is computed from cumulative
///    balance checkpoints pushed by the ReservePool on every backing change;
///  - hysteresis: enter at TWAB >= {floor}; once certified, drop only after TWAB
///    < 90% of {certifiedFloor} on 3 CONSECUTIVE evaluations (a recovered
///    evaluation resets the streak);
///  - live condition ({isLive}): because removal takes days, a certified sarraf
///    whose backing NOW is below that 90% line cannot add members, hand out
///    hawala or start a recovery until it is restored. Nothing a member does
///    depends on it;
///  - the maintainer may SUSPEND a sarraf after {SUSPEND_NOTICE} of public
///    notice, and cancel or lift it at once. A suspended sarraf is not live: it
///    cannot add members, hand out hawala, start a recovery or receive a
///    migration (a recovery it filed before can still be executed). No member
///    or holder loses anything by it, and no funds are touched;
///  - the maintainer (the ProtocolGuard's) may change the minimum between 1,000
///    and 50,000 USDT. Lowering applies at once. A rise is announced, applies to
///    newcomers after 30 days and to certified sarrafs after 60;
///  - evaluate() evaluates msg.sender and is rate-limited to once per 24h per
///    sarraf (referee interpretation);
///  - v1 (audit D-B): evaluateFor(sarraf) lets the maintainer run the same
///    evaluation for a CERTIFIED sarraf. It can only keep or drop
///    certification, never grant it, and it shares the sarraf's 24h cooldown.
///
/// TWAB design: per-sarraf checkpoint array of
/// (timestamp, balance, cumulative ∫balance·dt). The average over the trailing
/// window is (cumAt(now) − cumAt(now − 7d)) / 7d, with a single integer
/// division at the end so a constant balance held over the whole window yields
/// the exact balance (the referee asserts exact TWAB values).
contract SarrafRegistry is ISarrafRegistry {
    // ------------------------------------------------------------- constants
    uint256 public constant DEFAULT_FLOOR = 5_000e6;
    /// The minimum can never be set above this.
    uint256 public constant MAX_FLOOR = 50_000e6;
    /// A rise applies to newcomers after this...
    uint256 public constant NEWCOMER_NOTICE = 30 days;
    /// ...and to sarrafs that must keep their certification after this.
    uint256 public constant CERTIFIED_NOTICE = 60 days;
    /// Notice before a suspension applies.
    uint256 public constant SUSPEND_NOTICE = 7 days;
    /// @dev 7 days on mainnet/tests. Made immutable (default-preserving: a 0
    /// constructor arg keeps 7 days) so a TESTNET deploy can pass a short window
    /// and let a Sarraf certify in minutes instead of waiting 7 real days. Never
    /// pass a non-zero value on a production deploy.
    uint256 public immutable TWAB_WINDOW;
    uint256 public constant EVALUATE_COOLDOWN = 24 hours;
    uint256 public constant EXIT_BPS = 90_00; // exit threshold: 90% of floor
    uint8 public constant LOW_STREAK_TO_DROP = 3;
    /// The minimum can never be set below this ($1k; audit A1: without an
    /// absolute minimum, dust certified Sybils).
    uint256 public constant MIN_ENTRY_TWAB = 1_000e6;

    /// A new minimum was set. It applies to newcomers from `newcomersAt` and to
    /// certified sarrafs from `certifiedAt` (both now for a lowering).
    event FloorChanged(uint256 floor, uint64 newcomersAt, uint64 certifiedAt);

    /// v1 (audit D-B): emitted by evaluateFor, whatever the outcome, so a desk
    /// (and monitoring) sees the maintainer driving its low streak.
    event EvaluatedFor(address indexed sarraf, address indexed caller, uint8 lowStreak);

    /// A suspension was announced; it applies from `from`.
    event SuspensionAnnounced(address indexed sarraf, uint64 from, string reason);
    /// An announced suspension was cancelled, or one in force was lifted.
    event SuspensionLifted(address indexed sarraf);

    // --------------------------------------------------------------- storage
    struct Checkpoint {
        uint64 timestamp;
        uint192 balance; // pool backing after the change (fits any 6-dec amount)
        uint256 cumulative; // ∫ balance dt from first checkpoint to `timestamp`
    }

    address public immutable deployer;
    address public reservePool; // set once via init

    mapping(address => Checkpoint[]) internal _checkpoints;
    /// The same history for ALL backing together (the cost vote's quorum).
    Checkpoint[] internal _totals;
    mapping(address => bool) internal _certified;
    mapping(address => bool) internal _accepting;
    mapping(address => uint64) public lastEvaluatedAt;
    /// When the sarraf was FIRST certified (0 = never); survives decertification.
    mapping(address => uint64) public firstCertifiedAt;
    mapping(address => uint8) public lowStreak;

    /// The minimum, or (while a rise is scheduled) the one it replaces.
    uint256 internal _baseFloor = DEFAULT_FLOOR;
    /// The announced rise; 0 = none was announced since the last lowering.
    uint256 public scheduledFloor;
    uint64 public floorRaisedAt;

    /// When the sarraf's announced suspension applies (0 = none).
    mapping(address => uint64) public suspendedFrom;

    /// @param twabWindow_ TWAB averaging window in seconds; pass 0 for the
    /// production default of 7 days. A short value is TESTNET-ONLY.
    constructor(uint256 twabWindow_) {
        deployer = msg.sender;
        TWAB_WINDOW = twabWindow_ == 0 ? 7 days : twabWindow_;
    }

    function init(address reservePool_) external {
        require(msg.sender == deployer, "SarrafRegistry: only deployer");
        require(reservePool == address(0), "SarrafRegistry: already initialized");
        require(reservePool_ != address(0), "SarrafRegistry: zero address");
        reservePool = reservePool_;
    }

    // -------------------------------------------------------- pool checkpoint

    /// @notice Pushed by the ReservePool on every backing change for `sarraf`.
    function checkpoint(address sarraf, uint256 newBalance) external {
        require(msg.sender == reservePool, "SarrafRegistry: only pool");
        require(newBalance <= type(uint192).max, "SarrafRegistry: balance overflow");
        Checkpoint[] storage cps = _checkpoints[sarraf];
        uint256 n = _totals.length;
        uint256 total = n == 0 ? 0 : _totals[n - 1].balance;
        total = total + newBalance - (cps.length == 0 ? 0 : cps[cps.length - 1].balance);
        _push(cps, newBalance);
        _push(_totals, total);
    }

    function _push(Checkpoint[] storage cps, uint256 newBalance) internal {
        uint256 n = cps.length;
        if (n > 0 && cps[n - 1].timestamp == uint64(block.timestamp)) {
            // Same-second update: cumulative unchanged (dt = 0), balance replaced.
            cps[n - 1].balance = uint192(newBalance);
            return;
        }
        uint256 cum;
        if (n > 0) {
            Checkpoint storage last = cps[n - 1];
            cum = last.cumulative + uint256(last.balance) * (block.timestamp - last.timestamp);
        }
        cps.push(
            Checkpoint({timestamp: uint64(block.timestamp), balance: uint192(newBalance), cumulative: cum})
        );
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc ISarrafRegistry
    /// @dev The minimum a NEWCOMER must average to be certified.
    function floor() public view returns (uint256) {
        return _floorAfter(NEWCOMER_NOTICE);
    }

    /// @notice The minimum a certified sarraf is held to.
    function certifiedFloor() public view returns (uint256) {
        return _floorAfter(CERTIFIED_NOTICE);
    }

    function _floorAfter(uint256 notice) internal view returns (uint256) {
        uint256 next = scheduledFloor;
        return next != 0 && block.timestamp >= uint256(floorRaisedAt) + notice ? next : _baseFloor;
    }

    /// @notice The pool backing of `sarraf` right now (not averaged).
    function backingNow(address sarraf) public view returns (uint256) {
        Checkpoint[] storage cps = _checkpoints[sarraf];
        return cps.length == 0 ? 0 : cps[cps.length - 1].balance;
    }

    /// @notice Certified, backed now by at least {exitThreshold} and not
    /// suspended: what a sarraf needs to add members, hand out hawala, start a
    /// recovery or receive a migration.
    function isLive(address sarraf) external view returns (bool) {
        return _certified[sarraf] && !isSuspended(sarraf) && backingNow(sarraf) >= exitThreshold();
    }

    /// @notice Whether a suspension is in force (announced and past its notice).
    function isSuspended(address sarraf) public view returns (bool) {
        uint64 from = suspendedFrom[sarraf];
        return from != 0 && block.timestamp >= from;
    }

    /// @inheritdoc ISarrafRegistry
    function twabOf(address sarraf) public view returns (uint256) {
        return _average(_checkpoints[sarraf], block.timestamp);
    }

    /// The window average of `sarraf` as it stood at `time` (not in the future).
    function twabAt(address sarraf, uint256 time) external view returns (uint256) {
        require(time <= block.timestamp, "SarrafRegistry: future");
        return _average(_checkpoints[sarraf], time);
    }

    /// The window average of all backing together, now.
    function totalTwab() external view returns (uint256) {
        return _average(_totals, block.timestamp);
    }

    function _average(Checkpoint[] storage cps, uint256 time) internal view returns (uint256) {
        if (cps.length == 0) return 0;
        uint256 windowStart = time > TWAB_WINDOW ? time - TWAB_WINDOW : 0;
        return (_cumulativeAt(cps, time) - _cumulativeAt(cps, windowStart)) / TWAB_WINDOW;
    }

    /// @inheritdoc ISarrafRegistry
    function isCertified(address sarraf) external view returns (bool) {
        return _certified[sarraf];
    }

    /// @inheritdoc ISarrafRegistry
    function isAccepting(address sarraf) external view returns (bool) {
        return _accepting[sarraf];
    }

    // -------------------------------------------------------------- mutations

    /// @inheritdoc ISarrafRegistry
    function evaluate() external {
        _evaluate(msg.sender);
    }

    /// @notice Audit D-B: the maintainer may evaluate a CERTIFIED sarraf, so a
    /// sarraf whose hawala has been redeemed away (by it or its customers)
    /// cannot stay certified just by never
    /// evaluating itself. Runs the exact check evaluate() runs, against the
    /// sarraf's own 24h cooldown (this call uses up the sarraf's slot, and vice
    /// versa), so it can never speed up the 3-evaluation exit. It can never
    /// certify: an uncertified target reverts.
    /// Maintainer only. The maintainer is the ProtocolGuard's, reached through
    /// the pool; an unguarded pool has none, so the call reverts.
    function evaluateFor(address sarraf) external {
        require(msg.sender == _maintainer(), "SarrafRegistry: not maintainer");
        require(_certified[sarraf], "SarrafRegistry: not certified");
        _evaluate(sarraf);
        emit EvaluatedFor(sarraf, msg.sender, lowStreak[sarraf]);
    }

    function _maintainer() internal view returns (address) {
        address g = IPoolGuard(reservePool).guard();
        return g == address(0) ? address(0) : IGuardMaintainer(g).maintainer();
    }

    /// @notice 90% of {certifiedFloor}: a certified sarraf's TWAB strictly
    /// below this counts as a low evaluation.
    function exitThreshold() public view returns (uint256) {
        return (certifiedFloor() * EXIT_BPS) / 100_00;
    }

    /// @notice Set the certification minimum. At or below what certified
    /// sarrafs are held to now: applies at once, and drops any announced rise.
    /// Above it: announced, see {NEWCOMER_NOTICE} and {CERTIFIED_NOTICE}. While
    /// a rise is under way, set the current minimum first to replace it.
    function setFloor(uint256 newFloor) external {
        require(msg.sender == _maintainer(), "SarrafRegistry: not maintainer");
        require(newFloor >= MIN_ENTRY_TWAB && newFloor <= MAX_FLOOR, "SarrafRegistry: floor out of range");
        uint256 held = certifiedFloor();
        uint64 nowTs = uint64(block.timestamp);
        if (newFloor <= held) {
            _baseFloor = newFloor;
            scheduledFloor = 0;
            floorRaisedAt = 0;
            emit FloorChanged(newFloor, nowTs, nowTs);
        } else {
            require(
                scheduledFloor == 0 || block.timestamp >= uint256(floorRaisedAt) + CERTIFIED_NOTICE,
                "SarrafRegistry: rise pending"
            );
            _baseFloor = held;
            scheduledFloor = newFloor;
            floorRaisedAt = nowTs;
            emit FloorChanged(newFloor, nowTs + uint64(NEWCOMER_NOTICE), nowTs + uint64(CERTIFIED_NOTICE));
        }
    }

    /// @notice Announce a suspension of `sarraf`, with the public `reason`. It
    /// applies {SUSPEND_NOTICE} from now. To change it, {unsuspend} first.
    function suspend(address sarraf, string calldata reason) external {
        require(msg.sender == _maintainer(), "SarrafRegistry: not maintainer");
        require(sarraf != address(0) && bytes(reason).length != 0, "SarrafRegistry: bad suspension");
        require(suspendedFrom[sarraf] == 0, "SarrafRegistry: already announced");
        uint64 from = uint64(block.timestamp + SUSPEND_NOTICE);
        suspendedFrom[sarraf] = from;
        emit SuspensionAnnounced(sarraf, from, reason);
    }

    /// @notice Cancel an announced suspension, or lift one in force, at once.
    function unsuspend(address sarraf) external {
        require(msg.sender == _maintainer(), "SarrafRegistry: not maintainer");
        require(suspendedFrom[sarraf] != 0, "SarrafRegistry: not suspended");
        delete suspendedFrom[sarraf];
        emit SuspensionLifted(sarraf);
    }

    function _evaluate(address sarraf) internal {
        uint64 last = lastEvaluatedAt[sarraf];
        require(last == 0 || block.timestamp >= uint256(last) + EVALUATE_COOLDOWN, "SarrafRegistry: cooldown");
        lastEvaluatedAt[sarraf] = uint64(block.timestamp);

        uint256 twab = twabOf(sarraf);

        if (!_certified[sarraf]) {
            if (twab >= floor()) {
                _certified[sarraf] = true;
                if (firstCertifiedAt[sarraf] == 0) firstCertifiedAt[sarraf] = uint64(block.timestamp);
                lowStreak[sarraf] = 0;
                emit Certified(sarraf);
            }
            return;
        }

        // Hysteresis exit: STRICTLY below 90% of the minimum counts as low.
        if (twab < exitThreshold()) {
            uint8 streak = lowStreak[sarraf] + 1;
            if (streak >= LOW_STREAK_TO_DROP) {
                _certified[sarraf] = false;
                lowStreak[sarraf] = 0;
                emit Decertified(sarraf);
            } else {
                lowStreak[sarraf] = streak;
            }
        } else {
            lowStreak[sarraf] = 0; // recovered evaluation resets the streak
        }
    }

    /// @inheritdoc ISarrafRegistry
    function setAccepting(bool accepting) external {
        _accepting[msg.sender] = accepting;
    }

    // ------------------------------------------------------------- internals

    /// @dev Cumulative ∫balance·dt at time `t`: binary-search the rightmost
    /// checkpoint with timestamp <= t, then extend linearly.
    function _cumulativeAt(Checkpoint[] storage cps, uint256 t) internal view returns (uint256) {
        uint256 n = cps.length;
        if (n == 0 || t < cps[0].timestamp) return 0;
        uint256 lo = 0;
        uint256 hi = n - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (cps[mid].timestamp <= t) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        Checkpoint storage cp = cps[lo];
        return cp.cumulative + uint256(cp.balance) * (t - cp.timestamp);
    }
}
