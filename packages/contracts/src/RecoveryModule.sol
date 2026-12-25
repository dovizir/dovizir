// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MemberRegistry} from "./MemberRegistry.sol";
import {ISarrafRegistry} from "dovizir-acceptance/interfaces/IDovizir.sol";

/// Owner management surface of Coinbase Smart Wallet v1.1 (MultiOwnable).
/// Owners are bytes: abi.encode(address) or abi.encode(x, y) for a passkey.
interface IMultiOwnable {
    function addOwnerPublicKey(bytes32 x, bytes32 y) external;
    function removeOwnerAtIndex(uint256 index, bytes calldata owner) external;
    function ownerAtIndex(uint256 index) external view returns (bytes memory);
    function nextOwnerIndex() external view returns (uint256);
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
}

/// @title RecoveryModule — sarraf-assisted passkey recovery (v1)
/// @notice A customer who loses their phone gets a new passkey bound to the
/// SAME account (same address, same balance) through their sarraf:
///   0. the account opts in: {setRecoverer}(its sarraf) — done in the
///      onboarding batch. No rival sarraf can ever initiate (review F4);
///   1. that sarraf, while still the account's MemberRegistry sponsor AND
///      still certified, calls {initiate} with the new passkey's public key.
///      A decertified sarraf cannot START a recovery (decision 2026-12); a
///      request it started while certified may still execute — a lost-device
///      member cannot migrate, and decertification is routine (the TWAB
///      floor grows with TVL), so gating execute would strand them;
///   2. for DELAY (72h) the account (any current owner) or the initiator can
///      {cancel} — the RecoveryInitiated event drives the "your account is
///      being recovered" notification, which is the security mechanism;
///   3. after DELAY anyone calls {execute} (repeatedly, if the account has
///      many owner slots — review F3): the new passkey is added and EVERY
///      other owner removed — passkeys and address owners alike — except
///      this module (review F2: a planted address owner must not survive).
/// The module is an address-owner of the account, but its code only ever adds
/// and removes owners — it never calls execute, so recovery can rotate keys
/// and can never move funds.
/// Scope: this protects a LOST device. Owners on Coinbase Smart Wallet are
/// equal, so a thief who holds an unlocked passkey can remove this module
/// before the member reacts; recovery is not stolen-device protection.
contract RecoveryModule {
    uint256 public constant DELAY = 72 hours;
    /// Owner slots examined per {execute} call; bounds gas per call.
    uint256 public constant CHUNK = 256;
    /// Initiations per sarraf per UTC day (audit 2026-12 A1): every pending
    /// request carries a sponsored veto budget, so requests must not be
    /// mintable without bound. A desk re-keying more phones than this in a
    /// day waits until tomorrow.
    uint256 public constant MAX_INITIATIONS_PER_DAY = 20;

    struct Request {
        bytes32 x;
        bytes32 y;
        uint64 readyAt;
        address initiatedBy;
        uint64 cursor; // next owner index to examine
        bool started; // execution began: no more cancel
    }

    MemberRegistry public immutable memberRegistry;
    /// Read from the MemberRegistry (its sarrafRegistry is immutable), so the
    /// constructor and every deployment stay unchanged.
    ISarrafRegistry public immutable sarrafRegistry;
    mapping(address => Request) internal _requests;
    /// The sarraf the account itself chose as its recoverer.
    mapping(address => address) public recovererOf;

    struct DailyCount {
        uint64 day;
        uint64 count;
    }
    /// Initiations by each sarraf on its current day.
    mapping(address => DailyCount) public initiationsOf;

    event RecovererSet(address indexed account, address indexed sarraf);
    event RecoveryInitiated(address indexed account, address indexed sarraf, bytes32 x, bytes32 y, uint64 readyAt);
    event RecoveryCancelled(address indexed account);
    event RecoveryProgress(address indexed account, uint256 cursor, uint256 nextOwnerIndex);
    event RecoveryExecuted(address indexed account, bytes32 x, bytes32 y);

    constructor(MemberRegistry memberRegistry_) {
        require(address(memberRegistry_) != address(0), "Recovery: zero address");
        memberRegistry = memberRegistry_;
        sarrafRegistry = memberRegistry_.sarrafRegistry();
        require(address(sarrafRegistry) != address(0), "Recovery: zero address");
    }

    function requestOf(address account) external view returns (Request memory) {
        return _requests[account];
    }

    /// The account (msg.sender) names the sarraf allowed to recover it;
    /// address(0) opts out — which also disarms a pending request by any other
    /// sarraf (execute re-checks). Rehoming to another sarraf requires a new opt-in.
    /// Any CHANGE of recoverer also cancels a pending (not yet executing)
    /// request: re-opting in later must not re-arm a stale request that is
    /// already past its delay (no fresh 72h, no fresh RecoveryInitiated).
    function setRecoverer(address sarraf) external {
        _setRecoverer(msg.sender, sarraf);
    }

    /// The one recoverer-change path ({setRecoverer} and {onLeave}).
    function _setRecoverer(address account, address sarraf) internal {
        Request storage r = _requests[account];
        if (recovererOf[account] != sarraf && r.readyAt != 0 && !r.started) {
            delete _requests[account];
            emit RecoveryCancelled(account);
        }
        recovererOf[account] = sarraf;
        emit RecovererSet(account, sarraf);
    }

    /// MemberRegistry.leave: a member that leaves its sarraf loses its
    /// recoverer and its pending request. A request already executing (past
    /// the veto window) blocks the leave, so leaving cannot abort what a veto
    /// no longer could.
    function onLeave(address account) external {
        require(msg.sender == address(memberRegistry), "Recovery: only registry");
        require(!_requests[account].started, "Recovery: executing");
        // Same path as an opt-out: clearing the recoverer cancels a pending request.
        if (recovererOf[account] != address(0)) _setRecoverer(account, address(0));
        // Defensive: a request can only exist with a recoverer set, but leaving
        // must never leave one behind.
        if (_requests[account].readyAt != 0) {
            delete _requests[account];
            emit RecoveryCancelled(account);
        }
    }

    /// Only the account's own sarraf, and only if the account chose it. A new
    /// request replaces a pending (not yet executing) one and restarts the clock.
    function initiate(address account, bytes32 x, bytes32 y) external {
        address sarraf = memberRegistry.sarrafOf(account);
        require(sarraf != address(0) && sarraf == msg.sender, "Recovery: not the account's sarraf");
        require(recovererOf[account] == msg.sender, "Recovery: not chosen by the account");
        require(sarrafRegistry.isCertified(msg.sender), "Recovery: sarraf not certified");
        require(!_requests[account].started, "Recovery: executing");
        require(x != bytes32(0) || y != bytes32(0), "Recovery: empty key");
        DailyCount storage q = initiationsOf[msg.sender];
        uint64 today = uint64(block.timestamp / 1 days);
        if (q.day != today) (q.day, q.count) = (today, 0);
        require(q.count < MAX_INITIATIONS_PER_DAY, "Recovery: daily initiation limit");
        q.count += 1;
        uint64 readyAt = uint64(block.timestamp + DELAY);
        _requests[account] = Request(x, y, readyAt, msg.sender, 0, false);
        emit RecoveryInitiated(account, msg.sender, x, y, readyAt);
    }

    /// The account itself (any current owner, via a userop) vetoes; the
    /// initiating sarraf may withdraw. Not once execution has begun.
    function cancel(address account) external {
        Request memory r = _requests[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(!r.started, "Recovery: executing");
        require(msg.sender == account || msg.sender == r.initiatedBy, "Recovery: not allowed");
        delete _requests[account];
        emit RecoveryCancelled(account);
    }

    /// After DELAY, anyone. Each call examines up to CHUNK owner slots; the
    /// request completes (and is deleted) when the cursor reaches the
    /// account's nextOwnerIndex. Returns true when complete.
    function execute(address account) external returns (bool done) {
        Request storage r = _requests[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(block.timestamp >= r.readyAt, "Recovery: delay not over");
        IMultiOwnable acct = IMultiOwnable(account);
        bytes32 x = r.x;
        bytes32 y = r.y;
        if (!r.started) {
            // The initiating sarraf must still be the account's sarraf.
            require(memberRegistry.sarrafOf(account) == r.initiatedBy, "Recovery: sarraf changed");
            // ...and still the one the account chose (audit 2026-12 A2: an
            // opt-out during the delay must stop the pending request too).
            require(recovererOf[account] == r.initiatedBy, "Recovery: opt-in withdrawn");
            r.started = true;
            if (!acct.isOwnerPublicKey(x, y)) acct.addOwnerPublicKey(x, y);
        }

        bytes32 keepKey = keccak256(abi.encode(x, y));
        bytes32 keepSelf = keccak256(abi.encode(address(this)));
        uint256 n = acct.nextOwnerIndex();
        uint256 i = r.cursor;
        uint256 end = i + CHUNK < n ? i + CHUNK : n;
        for (; i < end; ++i) {
            bytes memory o = acct.ownerAtIndex(i);
            if (o.length == 0) continue; // already removed slot
            bytes32 h = keccak256(o);
            if (h != keepKey && h != keepSelf) acct.removeOwnerAtIndex(i, o);
        }
        if (i >= acct.nextOwnerIndex()) {
            delete _requests[account];
            emit RecoveryExecuted(account, x, y);
            return true;
        }
        r.cursor = uint64(i);
        emit RecoveryProgress(account, i, n);
        return false;
    }
}
