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
///  - certification ALSO needs a business check: {businessApprover}, an address
///    that can do nothing else, approves a sarraf whose business was checked
///    off chain (evidence stays off chain). Without an approver nobody can be
///    certified. Withdrawing an approval is public, applies {SUSPEND_NOTICE}
///    later, can be cancelled by approving again, and ends the certification;
///    to get it back a sarraf needs a new approval and a new evaluation. An
///    approval has a date and never lapses by itself;
///  - live condition ({isLive}): because removal takes days, a certified sarraf
///    whose backing NOW is below that 90% line cannot add members without their
///    consent, start a recovery or receive a migration until it is restored.
///    Nothing a member does depends on it;
///  - an UNCERTIFIED sarraf may hand out its hawala and add members who signed
///    their consent ({MemberRegistry.addMemberWithConsent}). Everything else a
///    sarraf does needs certification;
///  - the maintainer may SUSPEND a sarraf, certified or not, after
///    {SUSPEND_NOTICE} of public notice, and cancel or lift it at once. A
///    suspended sarraf cannot add members, hand out hawala, start a recovery or
///    receive a migration (a recovery it filed before can still be executed).
///    No member or holder loses anything by it, and no funds are touched;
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
    /// Notice before a suspension, or a withdrawn business approval, applies.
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

    event BusinessApproverSet(address indexed approver);
    /// The business was checked; `at` is the date of the check. Also cancels a
    /// withdrawal that has not applied yet.
    event BusinessApproved(address indexed sarraf, uint64 at);
    /// The approval is withdrawn; it ends at `from`.
    event BusinessApprovalWithdrawn(address indexed sarraf, uint64 from, string reason);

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
    /// Every sarraf with an announced suspension, and every certified one with
    /// a withdrawn approval (only the maintainer and the approver add).
    address[] internal _noticed;
    mapping(address => uint256) internal _noticedAt; // index + 1

    /// May approve businesses and withdraw approvals, nothing else.
    address public businessApprover;
    /// When the sarraf's business was last approved (0 = not approved).
    mapping(address => uint64) public businessApprovedAt;
    /// When a withdrawn approval ends (0 = not withdrawn).
    mapping(address => uint64) public approvalEndsAt;

    /// A stretch during which a sarraf stood: certified, and backed by at least
    /// {exitThreshold} apart from short dips (see {STANDING_GRACE}). `id` orders
    /// all stretches by start.
    struct Standing {
        uint64 start;
        uint64 end; // 0 = still running
        uint64 id;
        uint64 downAt; // when the current dip began; 0 = backed
        uint64 upSince; // since when backed without a dip
        uint64 debt; // recent time spent in dips, paid off by time backed
    }

    mapping(address => Standing[]) internal _standing;
    /// Start time of stretch `id` (1-based), so ascending.
    uint64[] internal _standingStarts;
    /// Fenwick tree over stretch ids: 1 while the stretch runs.
    mapping(uint256 => uint256) internal _standingTree;
    /// Sarrafs in a dip, or out of grace and not yet closed by {sync}.
    address[] internal _dipped;
    mapping(address => uint256) internal _dippedAt; // index + 1

    /// A certified sarraf whose backing falls below the line still stands this
    /// long, and keeps its stretch if the backing returns in time: holders can
    /// move its hawala away free, so a dip must not reset {standingCount}. The
    /// dips of one stretch share this allowance; it is paid off by one second
    /// for every {DIP_PAYOFF} seconds backed, so a stretch backed less than
    /// about 92% of the time ends.
    uint256 public constant STANDING_GRACE = 7 days;
    uint256 public constant DIP_PAYOFF = 12;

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

    /// One-time wiring by the deployer; afterwards {setBusinessApprover}.
    function initBusinessApprover(address approver) external {
        require(msg.sender == deployer, "SarrafRegistry: only deployer");
        require(businessApprover == address(0), "SarrafRegistry: already initialized");
        _setApprover(approver);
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
        _sync(sarraf);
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
    /// suspended: what a sarraf needs to add members without their consent,
    /// start a recovery or receive a migration.
    function isLive(address sarraf) external view returns (bool) {
        return isCertified(sarraf) && !isSuspended(sarraf) && backingNow(sarraf) >= exitThreshold();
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
    /// @dev Ends the moment a withdrawn approval does, before anyone calls in.
    function isCertified(address sarraf) public view returns (bool) {
        uint64 end = approvalEndsAt[sarraf];
        return _certified[sarraf] && (end == 0 || block.timestamp < end);
    }

    /// @notice Whether the sarraf's business check is in force.
    function isBusinessApproved(address sarraf) external view returns (bool) {
        uint64 end = approvalEndsAt[sarraf];
        return businessApprovedAt[sarraf] != 0 && (end == 0 || block.timestamp < end);
    }

    // Two views for the paymaster, which may not read the clock in validation
    // (ERC-7562): they answer without it.

    /// @notice Certified as recorded. An approval that ended may still show
    /// here until {sync}; use {isCertified} everywhere else.
    function holdsCertificate(address sarraf) external view returns (bool) {
        return _certified[sarraf];
    }

    /// @notice Certified, accepting moves, and with no suspension or withdrawal
    /// of its approval in force or announced.
    function takesMoves(address sarraf) external view returns (bool) {
        return _certified[sarraf] && _accepting[sarraf] && suspendedFrom[sarraf] == 0 && approvalEndsAt[sarraf] == 0;
    }

    /// @inheritdoc ISarrafRegistry
    function isAccepting(address sarraf) external view returns (bool) {
        return _accepting[sarraf];
    }

    // --------------------------------------------------------------- standing

    /// @notice How many sarrafs have been standing (certified and backed above
    /// the line, dips within grace aside) since `since` or earlier, and are not
    /// suspended now. The cost vote's one-each count.
    function standingCount(uint256 since) external view returns (uint256 n) {
        // Stretches that started by `since`: ids 1..lo.
        uint256 lo = 0;
        uint256 hi = _standingStarts.length;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (_standingStarts[mid - 1] <= since) lo = mid;
            else hi = mid - 1;
        }
        n = _prefix(lo);
        // Out of grace but not closed yet.
        for (uint256 i; i < _dipped.length; ++i) {
            Standing storage d = _last(_dipped[i]);
            if (d.start <= since && _expired(d, block.timestamp)) --n;
        }
        for (uint256 i; i < _noticed.length; ++i) {
            address s = _noticed[i];
            if (!_barredAt(s, block.timestamp) || _standing[s].length == 0) continue;
            Standing storage st = _last(s);
            if (st.end == 0 && st.start <= since && !_expired(st, block.timestamp)) --n;
        }
    }

    /// @notice Whether `sarraf`, at time `at`, had been standing since `since`
    /// or earlier, was not suspended and had its business approval. What
    /// happened after `at` does not change the answer (except that a suspension
    /// may have been lifted).
    function wasStanding(address sarraf, uint256 at, uint256 since) external view returns (bool) {
        if (_barredAt(sarraf, at)) return false;
        Standing[] storage st = _standing[sarraf];
        // The last stretch that had started by `at`.
        uint256 lo = 0;
        uint256 hi = st.length;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (st[mid - 1].start <= at) lo = mid;
            else hi = mid - 1;
        }
        if (lo == 0) return false;
        Standing storage last = st[lo - 1];
        if (last.start > since) return false;
        // `>=`: ended in this very second still counts (a vote must not be
        // switched off in the block that files the claim).
        if (last.end != 0) return last.end >= at;
        return !_expired(last, at);
    }

    /// @notice Bring `sarraf`'s standing up to date (after the minimum changed;
    /// or its business approval ended; every backing change and evaluation
    /// already does). Anyone.
    function sync(address sarraf) external {
        _sync(sarraf);
    }

    /// Suspended, or past the end of a withdrawn approval, at `at`.
    function _barredAt(address sarraf, uint256 at) internal view returns (bool) {
        uint64 from = suspendedFrom[sarraf];
        uint64 end = approvalEndsAt[sarraf];
        return (from != 0 && from <= at) || (end != 0 && end <= at);
    }

    /// Records that a withdrawn approval has ended: the certificate goes, and
    /// the sarraf's standing ended at that moment, not now.
    function _endApproval(address sarraf) internal {
        uint64 end = approvalEndsAt[sarraf];
        if (end == 0 || block.timestamp < end) return;
        delete approvalEndsAt[sarraf];
        delete businessApprovedAt[sarraf];
        _dropNotice(sarraf);
        if (!_certified[sarraf]) return;
        _certified[sarraf] = false;
        lowStreak[sarraf] = 0;
        emit Decertified(sarraf);
        if (_standing[sarraf].length == 0) return;
        Standing storage st = _last(sarraf);
        // A dip is only ever recorded through {_sync}, so before `end`.
        if (st.end == 0) _close(sarraf, st, _expired(st, end) ? st.downAt + uint64(STANDING_GRACE) : end);
    }

    function _sync(address sarraf) internal {
        _endApproval(sarraf);
        bool certified = _certified[sarraf];
        bool up = certified && backingNow(sarraf) >= exitThreshold();
        Standing[] storage all = _standing[sarraf];
        if (all.length != 0 && all[all.length - 1].end == 0) {
            Standing storage st = all[all.length - 1];
            uint64 nowTs = uint64(block.timestamp);
            if (!certified) {
                _close(sarraf, st, _expired(st, nowTs) ? st.downAt + uint64(STANDING_GRACE) : nowTs);
                return;
            }
            if (st.downAt == 0) {
                if (up) return;
                st.downAt = nowTs;
                _dipped.push(sarraf);
                _dippedAt[sarraf] = _dipped.length;
                return;
            }
            if (_expired(st, nowTs)) {
                _close(sarraf, st, st.downAt + uint64(STANDING_GRACE));
            } else {
                if (!up) return;
                uint256 paid = (st.downAt - st.upSince) / DIP_PAYOFF;
                uint256 debt = (st.debt > paid ? st.debt - paid : 0) + (nowTs - st.downAt);
                if (debt <= STANDING_GRACE) {
                    st.debt = uint64(debt);
                    st.upSince = nowTs;
                    st.downAt = 0;
                    _undip(sarraf);
                    return;
                }
                _close(sarraf, st, nowTs);
            }
        }
        if (!up) return;
        _standingStarts.push(uint64(block.timestamp));
        uint256 id = _standingStarts.length;
        all.push(Standing(uint64(block.timestamp), 0, uint64(id), 0, uint64(block.timestamp), 0));
        // Append to the Fenwick tree: node `id` covers (id - low, id].
        _standingTree[id] = 1 + _prefix(id - 1) - _prefix(id - (id & (~id + 1)));
    }

    function _close(address sarraf, Standing storage st, uint64 end) internal {
        st.end = end;
        if (st.downAt != 0) _undip(sarraf);
        for (uint256 i = st.id; i <= _standingStarts.length; i += i & (~i + 1)) {
            _standingTree[i] -= 1;
        }
    }

    function _undip(address sarraf) internal {
        uint256 at = _dippedAt[sarraf];
        address moved = _dipped[_dipped.length - 1];
        _dipped[at - 1] = moved;
        _dippedAt[moved] = at;
        _dipped.pop();
        delete _dippedAt[sarraf];
    }

    function _last(address sarraf) internal view returns (Standing storage) {
        Standing[] storage st = _standing[sarraf];
        return st[st.length - 1];
    }

    function _expired(Standing storage st, uint256 at) internal view returns (bool) {
        return st.downAt != 0 && at >= uint256(st.downAt) + STANDING_GRACE;
    }

    function _prefix(uint256 i) internal view returns (uint256 sum) {
        for (; i != 0; i &= i - 1) {
            sum += _standingTree[i];
        }
    }

    // -------------------------------------------------------------- mutations

    /// @inheritdoc ISarrafRegistry
    /// @dev Without a business approval there is nothing to win, so the call
    /// reverts instead of using up the day's evaluation.
    function evaluate() external {
        require(_certified[msg.sender] || _approvedForGood(msg.sender), "SarrafRegistry: business not approved");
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
        require(msg.sender == maintainer(), "SarrafRegistry: not maintainer");
        require(isCertified(sarraf), "SarrafRegistry: not certified");
        _evaluate(sarraf);
        emit EvaluatedFor(sarraf, msg.sender, lowStreak[sarraf]);
    }

    /// @notice The ProtocolGuard's maintainer (zero on an unguarded pool).
    function maintainer() public view returns (address) {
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
        require(msg.sender == maintainer(), "SarrafRegistry: not maintainer");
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
        require(msg.sender == maintainer(), "SarrafRegistry: not maintainer");
        require(sarraf != address(0) && bytes(reason).length != 0, "SarrafRegistry: bad suspension");
        require(suspendedFrom[sarraf] == 0, "SarrafRegistry: already announced");
        uint64 from = uint64(block.timestamp + SUSPEND_NOTICE);
        suspendedFrom[sarraf] = from;
        _addNotice(sarraf);
        emit SuspensionAnnounced(sarraf, from, reason);
    }

    /// @notice Cancel an announced suspension, or lift one in force, at once.
    function unsuspend(address sarraf) external {
        require(msg.sender == maintainer(), "SarrafRegistry: not maintainer");
        require(suspendedFrom[sarraf] != 0, "SarrafRegistry: not suspended");
        delete suspendedFrom[sarraf];
        _dropNotice(sarraf);
        emit SuspensionLifted(sarraf);
    }

    function _addNotice(address sarraf) internal {
        if (_noticedAt[sarraf] != 0) return;
        _noticed.push(sarraf);
        _noticedAt[sarraf] = _noticed.length;
    }

    /// Only once neither a suspension nor a withdrawal is left.
    function _dropNotice(address sarraf) internal {
        if (suspendedFrom[sarraf] != 0 || approvalEndsAt[sarraf] != 0) return;
        uint256 at = _noticedAt[sarraf];
        if (at == 0) return;
        address moved = _noticed[_noticed.length - 1];
        _noticed[at - 1] = moved;
        _noticedAt[moved] = at;
        _noticed.pop();
        delete _noticedAt[sarraf];
    }

    // ------------------------------------------------------- business check

    /// @notice The maintainer names the address that approves businesses. What
    /// the last one approved stays approved.
    function setBusinessApprover(address approver) external {
        require(msg.sender == maintainer(), "SarrafRegistry: not maintainer");
        require(approver != msg.sender, "SarrafRegistry: approver is the maintainer");
        _setApprover(approver);
    }

    function _setApprover(address approver) internal {
        require(approver != address(0), "SarrafRegistry: zero address");
        businessApprover = approver;
        emit BusinessApproverSet(approver);
    }

    /// @notice `sarraf` was checked today and is a real business. It does not
    /// certify: the sarraf still needs its average and calls {evaluate}. Calling
    /// again renews the date, and cancels a withdrawal still in its notice.
    function approveBusiness(address sarraf) external {
        require(msg.sender == businessApprover, "SarrafRegistry: not approver");
        require(sarraf != address(0), "SarrafRegistry: zero address");
        // An approval that already ended cost the certificate; this is a new one.
        _endApproval(sarraf);
        delete approvalEndsAt[sarraf];
        _dropNotice(sarraf);
        businessApprovedAt[sarraf] = uint64(block.timestamp);
        emit BusinessApproved(sarraf, uint64(block.timestamp));
    }

    /// @notice Withdraw an approval, with the public `reason`. It ends, and the
    /// certification with it, {SUSPEND_NOTICE} from now. Members and their
    /// hawala are not touched.
    function withdrawBusinessApproval(address sarraf, string calldata reason) external {
        require(msg.sender == businessApprover, "SarrafRegistry: not approver");
        require(bytes(reason).length != 0, "SarrafRegistry: no reason");
        require(_approvedForGood(sarraf), "SarrafRegistry: not approved");
        uint64 from = uint64(block.timestamp + SUSPEND_NOTICE);
        approvalEndsAt[sarraf] = from;
        // Only a certified sarraf has a standing to end (and none can be certified
        // meanwhile), so the list cannot be filled with made-up sarrafs.
        if (_certified[sarraf]) _addNotice(sarraf);
        emit BusinessApprovalWithdrawn(sarraf, from, reason);
    }

    /// Approved, and no withdrawal announced: what a new certification needs.
    function _approvedForGood(address sarraf) internal view returns (bool) {
        return businessApprovedAt[sarraf] != 0 && approvalEndsAt[sarraf] == 0;
    }

    function _evaluate(address sarraf) internal {
        uint64 last = lastEvaluatedAt[sarraf];
        require(last == 0 || block.timestamp >= uint256(last) + EVALUATE_COOLDOWN, "SarrafRegistry: cooldown");
        lastEvaluatedAt[sarraf] = uint64(block.timestamp);
        _endApproval(sarraf);

        uint256 twab = twabOf(sarraf);

        if (!_certified[sarraf]) {
            if (twab >= floor() && _approvedForGood(sarraf)) {
                _certified[sarraf] = true;
                if (firstCertifiedAt[sarraf] == 0) firstCertifiedAt[sarraf] = uint64(block.timestamp);
                lowStreak[sarraf] = 0;
                emit Certified(sarraf);
                _sync(sarraf);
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
        _sync(sarraf);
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
