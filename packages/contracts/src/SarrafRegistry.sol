// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ISarrafRegistry} from "dovizir-acceptance/interfaces/IDovizir.sol";

interface IPoolTotals {
    function totalDeposits() external view returns (uint256);
    function guard() external view returns (address);
}

interface IGuardMaintainer {
    function maintainer() external view returns (address);
}

/// @title SarrafRegistry — TWAB-based Sarraf certification with hysteresis
/// @notice Implements the frozen ISarrafRegistry:
///  - certification floor = min(totalDeposits / 5, 1_000_000e6) using SPOT
///    total deposits (referee interpretation);
///  - a sarraf's 7-day TWAB of pool backing is computed from cumulative
///    balance checkpoints pushed by the ReservePool on every backing change;
///  - hysteresis: enter at TWAB >= floor; once certified, drop only after TWAB
///    < 90% of floor on 3 CONSECUTIVE evaluations (a recovered evaluation
///    resets the streak);
///  - evaluate() evaluates msg.sender and is rate-limited to once per 24h per
///    sarraf (referee interpretation);
///  - v1 (audit D-B): evaluateFor(sarraf) lets the MAINTAINER (the
///    ProtocolGuard's) run the same evaluation for a CERTIFIED sarraf. It can
///    only keep or drop certification, never grant it, and it shares the
///    sarraf's 24h cooldown;
///  - v1 (audit D-B): the exit band is 90% of the ENTRY threshold
///    max(floor, MIN_ENTRY_TWAB), so it is never below $900.
///
/// TWAB design: per-sarraf checkpoint array of
/// (timestamp, balance, cumulative ∫balance·dt). The average over the trailing
/// window is (cumAt(now) − cumAt(now − 7d)) / 7d, with a single integer
/// division at the end so a constant balance held over the whole window yields
/// the exact balance (the referee asserts exact TWAB values).
contract SarrafRegistry is ISarrafRegistry {
    // ------------------------------------------------------------- constants
    uint256 public constant FLOOR_CAP = 1_000_000e6; // $1M in 6-decimal mock USDT
    /// @dev 7 days on mainnet/tests. Made immutable (default-preserving: a 0
    /// constructor arg keeps 7 days) so a TESTNET deploy can pass a short window
    /// and let a Sarraf certify in minutes instead of waiting 7 real days. Never
    /// pass a non-zero value on a production deploy.
    uint256 public immutable TWAB_WINDOW;
    uint256 public constant EVALUATE_COOLDOWN = 24 hours;
    uint256 public constant EXIT_BPS = 90_00; // exit threshold: 90% of floor
    uint8 public constant LOW_STREAK_TO_DROP = 3;
    /// @dev Audit A1 (verify): entry also needs an ABSOLUTE minimum backing
    /// average. `twab > 0` alone let 1 micro-USDT certify whenever TVL < 25
    /// micro-USDT (floor() rounds to 0): a quiet bootstrap week, or TVL redeemed
    /// back to zero later, certified Sybils for dust (41 sticky Sybils for under
    /// 10 USDT by staging). Audit D-B: the exit band is 90% of
    /// max(floor, MIN_ENTRY_TWAB) too (see exitThreshold), so a sarraf that
    /// drains the pool down to floor() == 0 still decertifies.
    uint256 public constant MIN_ENTRY_TWAB = 1_000e6; // $1k

    /// v1 (audit D-B): emitted by evaluateFor, whatever the outcome, so a desk
    /// (and monitoring) sees the maintainer driving its low streak.
    event EvaluatedFor(address indexed sarraf, address indexed caller, uint8 lowStreak);

    // --------------------------------------------------------------- storage
    struct Checkpoint {
        uint64 timestamp;
        uint192 balance; // pool backing after the change (fits any 6-dec amount)
        uint256 cumulative; // ∫ balance dt from first checkpoint to `timestamp`
    }

    address public immutable deployer;
    address public reservePool; // set once via init

    mapping(address => Checkpoint[]) internal _checkpoints;
    mapping(address => bool) internal _certified;
    mapping(address => bool) internal _accepting;
    mapping(address => uint64) public lastEvaluatedAt;
    /// When the sarraf was FIRST certified (0 = never); survives decertification.
    mapping(address => uint64) public firstCertifiedAt;
    mapping(address => uint8) public lowStreak;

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
    function floor() public view returns (uint256) {
        uint256 fifth = IPoolTotals(reservePool).totalDeposits() / 5;
        return fifth < FLOOR_CAP ? fifth : FLOOR_CAP;
    }

    /// @inheritdoc ISarrafRegistry
    function twabOf(address sarraf) public view returns (uint256) {
        Checkpoint[] storage cps = _checkpoints[sarraf];
        if (cps.length == 0) return 0;
        uint256 nowTs = block.timestamp;
        uint256 windowStart = nowTs > TWAB_WINDOW ? nowTs - TWAB_WINDOW : 0;
        uint256 cumEnd = _cumulativeAt(cps, nowTs);
        uint256 cumStart = _cumulativeAt(cps, windowStart);
        return (cumEnd - cumStart) / TWAB_WINDOW;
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
    /// sarraf that has drained its backing (issue-to-self + redeem cycles at
    /// 0.9%, or plain redemptions) cannot stay certified just by never
    /// evaluating itself. Runs the exact check evaluate() runs, against the
    /// sarraf's own 24h cooldown (this call uses up the sarraf's slot, and vice
    /// versa), so it can never speed up the 3-evaluation exit. It can never
    /// certify: an uncertified target reverts.
    /// Maintainer only: floor() reads SPOT deposits, so an open call let anyone
    /// with capital raise the floor for three evaluations and decertify honest,
    /// fully backed sarrafs. The maintainer is the ProtocolGuard's, reached
    /// through the pool; an unguarded pool has none, so the call reverts.
    function evaluateFor(address sarraf) external {
        require(msg.sender == _maintainer(), "SarrafRegistry: not maintainer");
        require(_certified[sarraf], "SarrafRegistry: not certified");
        _evaluate(sarraf);
        emit EvaluatedFor(sarraf, msg.sender, lowStreak[sarraf]);
    }

    function _maintainer() internal view returns (address) {
        address g = IPoolTotals(reservePool).guard();
        return g == address(0) ? address(0) : IGuardMaintainer(g).maintainer();
    }

    /// @notice 90% of the entry threshold max(floor, MIN_ENTRY_TWAB): a
    /// certified sarraf's TWAB strictly below this counts as a low evaluation.
    function exitThreshold() public view returns (uint256) {
        uint256 f = floor();
        uint256 entry = f > MIN_ENTRY_TWAB ? f : MIN_ENTRY_TWAB;
        return (entry * EXIT_BPS) / 100_00;
    }

    function _evaluate(address sarraf) internal {
        uint64 last = lastEvaluatedAt[sarraf];
        require(last == 0 || block.timestamp >= uint256(last) + EVALUATE_COOLDOWN, "SarrafRegistry: cooldown");
        lastEvaluatedAt[sarraf] = uint64(block.timestamp);

        uint256 twab = twabOf(sarraf);

        if (!_certified[sarraf]) {
            // Audit A1: before the first deposit floor() == 0, and `0 >= 0`
            // certified any caller with no backing at all (sticky, so for
            // good). Entry also needs at least MIN_ENTRY_TWAB of backing
            // average, so a tiny floor cannot be met with dust either.
            if (twab >= MIN_ENTRY_TWAB && twab >= floor()) {
                _certified[sarraf] = true;
                if (firstCertifiedAt[sarraf] == 0) firstCertifiedAt[sarraf] = uint64(block.timestamp);
                lowStreak[sarraf] = 0;
                emit Certified(sarraf);
            }
            return;
        }

        // Hysteresis exit: STRICTLY below 90% of the entry threshold counts as
        // low. Audit D-B: the threshold has the same $1k minimum as entry, so a
        // sarraf that drained the pool (floor() -> 0) still exits.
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
