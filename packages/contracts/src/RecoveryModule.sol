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
    function isOwnerAddress(address account) external view returns (bool);
}

/// {SarrafRegistry.isLive}: certified, backed above the line, not suspended.
interface ILiveSarraf {
    function isLive(address sarraf) external view returns (bool);
    function isSuspended(address sarraf) external view returns (bool);
}

/// @title RecoveryModule — opt-in passkey recovery (v1)
/// @notice TWO independent recoverers, each OFF until the account itself opts
/// in: its sarraf (72 h delay) and Dovizir (7 days; phone and email are checked
/// off chain, {dovizirRecoverer} signs on chain). Coexistence: each has its own
/// request slot and its own clock. A request filed while the other is pending
/// is queued BEHIND it (ready no earlier than the other's readyAt +
/// QUEUE_GRACE), so a later request can never overtake or shorten an earlier
/// one, and neither side can keep the other from filing. Whichever executes
/// deletes the other (with its own Cancelled event). The account cancels both
/// at once; a recoverer cancels only its own.
/// The module also records the account's self-held backup keys ({setBackupKey}:
/// recovery words, hardware wallet). Those are ordinary address owners of the
/// account; a recovery by either recoverer removes them like any other owner.
///
/// Sarraf recovery:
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
    /// Dovizir recovery waits longer: its checks happen off chain.
    uint256 public constant DOVIZIR_DELAY = 7 days;
    /// A queued request becomes ready at least this long after the one ahead.
    uint256 public constant QUEUE_GRACE = 72 hours;
    /// All Dovizir initiations per UTC day: bounds a stolen recovery key.
    uint256 public constant MAX_DOVIZIR_INITIATIONS_PER_DAY = 5;
    /// {backupKeyOf} kinds.
    uint8 public constant KIND_WORDS = 1;
    uint8 public constant KIND_HARDWARE = 2;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant BACKUP_KEY_TYPEHASH = keccak256("BackupKey(address account,uint8 kind)");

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

    /// ProtocolGuard's maintainer: may only replace {dovizirRecoverer}.
    address public immutable maintainer;
    /// The dedicated key that files Dovizir recoveries; zero = feature off.
    address public dovizirRecoverer;
    /// The account's own opt-in to Dovizir recovery.
    mapping(address => bool) public dovizirRecoveryOf;
    mapping(address => Request) internal _dovizir;
    DailyCount public dovizirInitiations;
    /// account => kind => the backup key the account registered (zero = none).
    /// It is in force only while that key is also an owner of the account.
    mapping(address => mapping(uint8 => address)) public backupKeyOf;

    event RecovererSet(address indexed account, address indexed sarraf);
    event RecoveryInitiated(address indexed account, address indexed sarraf, bytes32 x, bytes32 y, uint64 readyAt);
    event RecoveryCancelled(address indexed account);
    event RecoveryProgress(address indexed account, uint256 cursor, uint256 nextOwnerIndex);
    event RecoveryExecuted(address indexed account, bytes32 x, bytes32 y);
    event DovizirRecovererChanged(address indexed recoverer);
    event DovizirRecoverySet(address indexed account, bool on);
    event DovizirRecoveryInitiated(
        address indexed account, address indexed recoverer, bytes32 x, bytes32 y, uint64 readyAt
    );
    event DovizirRecoveryCancelled(address indexed account);
    event BackupKeySet(address indexed account, uint8 kind, address indexed key);

    constructor(MemberRegistry memberRegistry_, address maintainer_, address dovizirRecoverer_) {
        require(address(memberRegistry_) != address(0) && maintainer_ != address(0), "Recovery: zero address");
        maintainer = maintainer_;
        dovizirRecoverer = dovizirRecoverer_;
        memberRegistry = memberRegistry_;
        sarrafRegistry = memberRegistry_.sarrafRegistry();
        require(address(sarrafRegistry) != address(0), "Recovery: zero address");
    }

    function requestOf(address account) external view returns (Request memory) {
        return _requests[account];
    }

    function dovizirRequestOf(address account) external view returns (Request memory) {
        return _dovizir[account];
    }

    /// readyAt of the latest request the account can still veto (0 = none);
    /// the paymaster budgets sponsored vetoes per value.
    function vetoableReadyAt(address account) external view returns (uint64 readyAt) {
        Request storage s = _requests[account];
        Request storage d = _dovizir[account];
        if (!s.started) readyAt = s.readyAt;
        if (!d.started && d.readyAt > readyAt) readyAt = d.readyAt;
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

    /// MemberRegistry.rehome: a member that moves to another sarraf drops the
    /// old one as recoverer, with its pending request (else moving back would
    /// re-arm it). A request already executing carries on: the move itself must
    /// never be blocked.
    function onRehome(address account) external {
        require(msg.sender == address(memberRegistry), "Recovery: only registry");
        if (_requests[account].started) return;
        if (recovererOf[account] != address(0)) _setRecoverer(account, address(0));
    }

    /// Only the account's own sarraf, and only if the account chose it. A new
    /// request replaces a pending (not yet executing) one and restarts the clock.
    function initiate(address account, bytes32 x, bytes32 y) external {
        address sarraf = memberRegistry.sarrafOf(account);
        require(sarraf != address(0) && sarraf == msg.sender, "Recovery: not the account's sarraf");
        require(recovererOf[account] == msg.sender, "Recovery: not chosen by the account");
        require(sarrafRegistry.isCertified(msg.sender), "Recovery: sarraf not certified");
        require(ILiveSarraf(address(sarrafRegistry)).isLive(msg.sender), "Recovery: backing too low");
        _checkNewRequest(account, x, y);
        _spend(initiationsOf[msg.sender], MAX_INITIATIONS_PER_DAY);
        uint64 readyAt = _queuedReadyAt(DELAY, _dovizirLive(account), _dovizir[account].readyAt);
        _requests[account] = Request(x, y, readyAt, msg.sender, 0, false);
        emit RecoveryInitiated(account, msg.sender, x, y, readyAt);
    }

    // ------------------------------------------------------ Dovizir recovery

    /// Only the maintainer. Requests filed by the previous key stop being
    /// executable; accounts' opt-ins stay.
    function setDovizirRecoverer(address recoverer) external {
        require(msg.sender == maintainer, "Recovery: not maintainer");
        dovizirRecoverer = recoverer;
        emit DovizirRecovererChanged(recoverer);
    }

    /// The account (msg.sender) switches Dovizir recovery on or off. Switching
    /// off cancels a pending (not yet executing) request for good.
    function setDovizirRecovery(bool on) external {
        Request storage r = _dovizir[msg.sender];
        if (dovizirRecoveryOf[msg.sender] != on && r.readyAt != 0 && !r.started) _dropDovizir(msg.sender);
        dovizirRecoveryOf[msg.sender] = on;
        emit DovizirRecoverySet(msg.sender, on);
    }

    /// Only the dedicated recovery key, only for an opted-in account. A new
    /// request replaces its own pending one and restarts its clock.
    function initiateDovizir(address account, bytes32 x, bytes32 y) external {
        require(msg.sender == dovizirRecoverer, "Recovery: not the Dovizir key");
        require(dovizirRecoveryOf[account], "Recovery: not chosen by the account");
        _checkNewRequest(account, x, y);
        _spend(dovizirInitiations, MAX_DOVIZIR_INITIATIONS_PER_DAY);
        uint64 readyAt = _queuedReadyAt(DOVIZIR_DELAY, _sarrafLive(account), _requests[account].readyAt);
        _dovizir[account] = Request(x, y, readyAt, msg.sender, 0, false);
        emit DovizirRecoveryInitiated(account, msg.sender, x, y, readyAt);
    }

    // ----------------------------------------------------------- backup keys

    /// EIP-712 digest a backup key signs to say "I back up this account".
    function backupDigest(address account, uint8 kind) public view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Dovizir Recovery"), keccak256("1"), block.chainid, address(this))
        );
        bytes32 message = keccak256(abi.encode(BACKUP_KEY_TYPEHASH, account, kind));
        return keccak256(abi.encodePacked("\x19\x01", domain, message));
    }

    /// The account records (or, with key zero, forgets) a backup key. The key's
    /// own signature is required, so nobody can point someone else's key at
    /// their account and have a lost-phone search find it. This records only:
    /// adding and removing the owner is the account's own call.
    function setBackupKey(uint8 kind, address key, bytes calldata proof) external {
        require(kind == KIND_WORDS || kind == KIND_HARDWARE, "Recovery: bad kind");
        if (key != address(0)) {
            require(key != msg.sender && key != address(this), "Recovery: bad key");
            require(proof.length == 65, "Recovery: bad proof");
            address signer = ecrecover(
                backupDigest(msg.sender, kind), uint8(proof[64]), bytes32(proof[0:32]), bytes32(proof[32:64])
            );
            require(signer == key, "Recovery: bad proof");
        }
        backupKeyOf[msg.sender][kind] = key;
        emit BackupKeySet(msg.sender, kind, key);
    }

    /// Has `account` registered recovery words whose key is STILL its owner?
    /// IouToken asks before letting an account hold 1,000 or more, so removing
    /// the key (or a recovery, which removes every other owner) brings the
    /// limit back. Read live, never a stored flag. An account with no code has
    /// no owners, hence no words.
    function hasRecoveryWords(address account) external view returns (bool) {
        address key = backupKeyOf[account][KIND_WORDS];
        if (key == address(0) || account.code.length == 0) return false;
        try IMultiOwnable(account).isOwnerAddress(key) returns (bool owner) {
            return owner;
        } catch {
            return false;
        }
    }

    // ------------------------------------------------------- veto and execute

    /// The account itself (any current owner) vetoes every pending request; a
    /// recoverer may withdraw its own. Not once execution has begun.
    function cancel(address account) external {
        Request storage s = _requests[account];
        Request storage d = _dovizir[account];
        require(s.readyAt != 0 || d.readyAt != 0, "Recovery: no request");
        require(!s.started && !d.started, "Recovery: executing");
        bool owner = msg.sender == account;
        bool dropS = s.readyAt != 0 && (owner || msg.sender == s.initiatedBy);
        bool dropD = d.readyAt != 0 && (owner || msg.sender == d.initiatedBy);
        require(dropS || dropD, "Recovery: not allowed");
        if (dropS) _dropSarraf(account);
        if (dropD) _dropDovizir(account);
    }

    /// The sarraf's request, after its delay; anyone may call. Each call
    /// examines up to CHUNK owner slots; the request completes (and is deleted)
    /// when the cursor reaches the account's nextOwnerIndex. Returns true when
    /// complete.
    function execute(address account) external returns (bool done) {
        Request storage r = _requests[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(block.timestamp >= r.readyAt, "Recovery: delay not over");
        if (!r.started) {
            // The initiating sarraf must still be the account's sarraf.
            require(memberRegistry.sarrafOf(account) == r.initiatedBy, "Recovery: sarraf changed");
            // ...and still the one the account chose (audit 2026-12 A2: an
            // opt-out during the delay must stop the pending request too).
            require(recovererOf[account] == r.initiatedBy, "Recovery: opt-in withdrawn");
            // A rotation already begun is finished; none starts while suspended.
            require(!ILiveSarraf(address(sarrafRegistry)).isSuspended(r.initiatedBy), "Recovery: sarraf suspended");
            if (_dovizir[account].readyAt != 0) _dropDovizir(account);
        }
        return _rotate(account, r);
    }

    /// The same, for Dovizir's request.
    function executeDovizir(address account) external returns (bool done) {
        Request storage r = _dovizir[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(block.timestamp >= r.readyAt, "Recovery: delay not over");
        if (!r.started) {
            require(dovizirRecoveryOf[account], "Recovery: opt-in withdrawn");
            require(r.initiatedBy == dovizirRecoverer, "Recovery: key replaced");
            if (_requests[account].readyAt != 0) _dropSarraf(account);
        }
        return _rotate(account, r);
    }

    function _rotate(address account, Request storage r) internal returns (bool done) {
        IMultiOwnable acct = IMultiOwnable(account);
        bytes32 x = r.x;
        bytes32 y = r.y;
        if (!r.started) {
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
            // The other side's slot was emptied when this one started.
            delete _requests[account];
            delete _dovizir[account];
            emit RecoveryExecuted(account, x, y);
            return true;
        }
        r.cursor = uint64(i);
        emit RecoveryProgress(account, i, n);
        return false;
    }

    // ------------------------------------------------------------- internals

    function _checkNewRequest(address account, bytes32 x, bytes32 y) internal view {
        require(!_requests[account].started && !_dovizir[account].started, "Recovery: executing");
        require(x != bytes32(0) || y != bytes32(0), "Recovery: empty key");
    }

    function _spend(DailyCount storage q, uint256 limit) internal {
        uint64 today = uint64(block.timestamp / 1 days);
        if (q.day != today) (q.day, q.count) = (today, 0);
        require(q.count < limit, "Recovery: daily initiation limit");
        q.count += 1;
    }

    /// now + delay, pushed behind the other side's request while that one can
    /// still execute.
    function _queuedReadyAt(uint256 delay, bool otherLive, uint64 otherReadyAt) internal view returns (uint64) {
        uint256 t = block.timestamp + delay;
        if (otherLive && otherReadyAt + QUEUE_GRACE > t) t = otherReadyAt + QUEUE_GRACE;
        return uint64(t);
    }

    function _sarrafLive(address account) internal view returns (bool) {
        Request storage r = _requests[account];
        return r.readyAt != 0 && recovererOf[account] == r.initiatedBy
            && memberRegistry.sarrafOf(account) == r.initiatedBy
            && !ILiveSarraf(address(sarrafRegistry)).isSuspended(r.initiatedBy);
    }

    function _dovizirLive(address account) internal view returns (bool) {
        Request storage r = _dovizir[account];
        return r.readyAt != 0 && dovizirRecoveryOf[account] && r.initiatedBy == dovizirRecoverer;
    }

    function _dropSarraf(address account) internal {
        delete _requests[account];
        emit RecoveryCancelled(account);
    }

    function _dropDovizir(address account) internal {
        delete _dovizir[account];
        emit DovizirRecoveryCancelled(account);
    }
}
