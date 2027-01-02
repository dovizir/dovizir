// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IMemberRegistry, ISarrafRegistry} from "dovizir-acceptance/interfaces/IDovizir.sol";

/// What {SarrafRegistry} adds to the frozen interface and is needed here.
interface ISarrafStatus {
    /// Certified, not suspended and backed above the line right now.
    function isLive(address sarraf) external view returns (bool);
    function isSuspended(address sarraf) external view returns (bool);
    function backingNow(address sarraf) external view returns (uint256);
    function firstCertifiedAt(address sarraf) external view returns (uint64);
    function maintainer() external view returns (address);
}

/// The {DovizirPaymaster}: each sarraf's gas balance, and the one factory that
/// deploys the app's accounts.
interface IGasTank {
    function tankOf(address sarraf) external view returns (uint256);
    function accountFactory() external view returns (address);
}

/// The {KycRegistry}: what its sarraf checked about each member.
interface IKyc {
    function record(address member, uint8 level) external;
    function tierOf(address member) external view returns (uint8);
}

interface IERC1271 {
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4);
}

/// Called on {MemberRegistry.leave}: the recovery module clears the account's
/// recoverer and cancels a pending (not yet executing) request.
interface IRecoveryOnLeave {
    function onLeave(address account) external;
    /// Called when hawala moves away from `fromSarraf`: drops that sarraf as
    /// recoverer. Never reverts.
    function onMove(address account, address fromSarraf) external;
}

/// @title MemberRegistry — single-sponsor membership records
/// @notice Implements the frozen IMemberRegistry:
///  - onboarding is Sarraf-initiated. {addMember} requires the caller to be
///    CERTIFIED and backed above the line right now. Any other sarraf that is
///    not suspended uses {addMemberWithConsent}: by personal invitation only,
///    so the account signs (else a fake sarraf could capture free addresses),
///    and the sarraf needs some USDT in the pool and gas for its members in
///    its tank. There is no limit on the number of members;
///  - a member belongs to exactly one sponsoring Sarraf at a time;
///  - removal only by the current sponsor;
///  - a member who moves hawala away from its sponsor ({onMove}, from the
///    ReservePool's migrate) stops being a member. A move makes nobody a
///    member: the sarraf moved to adds the account if it accepts it;
///  - {rehome} stays in the frozen interface (pool-only); the pool no longer
///    calls it.
/// Extension (not in the frozen interface): a member may {leave} its sarraf.
/// Joining a certified sarraf needs no consent (frozen addMember), so leaving
/// is the member's way out of a sponsor it did not choose. After leaving, for REJOIN_COOLDOWN
/// only the sarraf the member named may add it again, so the sarraf it left
/// (or any other) cannot grab the address back the moment it is free.
contract MemberRegistry is IMemberRegistry {
    ISarrafRegistry public immutable sarrafRegistry;
    address public immutable deployer;
    address public reservePool; // set once via init

    mapping(address => address) internal _sarrafOf;
    /// How many members each sarraf has now: sizes its gas reserve.
    mapping(address => uint256) public memberCount;

    /// Equal to RecoveryModule.DELAY: the window in which a departed member's
    /// address is reserved for the sarraf it named.
    uint256 public constant REJOIN_COOLDOWN = 72 hours;
    /// The recovery module notified on {leave}; set once by the deployer.
    address public recovery;

    struct Exit {
        address nextSarraf; // the only sarraf that may re-add before `until` (0: none)
        uint64 until;
    }
    mapping(address => Exit) public exitOf;

    /// Bumped whenever a membership ENDS (removal, leave, rehome): a record
    /// made during one membership (a KYC vouch) is not revived by the next,
    /// even with the same sarraf.
    mapping(address => uint256) public membershipEpochOf;

    /// The sarraf of an account's current or last membership.
    mapping(address => address) public lastSarrafOf;

    /// sarraf => account => in which order it first became that sarraf's member
    /// (from 1; see {budgetOf}), and how many places each sarraf has given.
    mapping(address => mapping(address => uint256)) public placeOf;
    mapping(address => uint256) public placesGiven;

    /// sarraf => account => that sarraf took the account off its own list, at least once.
    mapping(address => mapping(address => bool)) public removedBy;

    /// The paymaster (set once): tanks and the account factory.
    address public paymaster;

    /// The KYC registry (set once): every membership has a level in it.
    address public kyc;
    /// CELO a sarraf without a live certification must have in its tank when it
    /// adds a member: about $5, so its members' network fees are paid. Checked
    /// then only, never when it hands out. The maintainer may move it with the
    /// price of CELO, within these bounds.
    uint256 public newSarrafGas = 100 ether;
    uint256 public constant MIN_NEW_SARRAF_GAS = 1 ether;
    uint256 public constant MAX_NEW_SARRAF_GAS = 1_000 ether;
    /// "Some USDT in the pool": 1 USDT.
    uint256 public constant MIN_NEW_SARRAF_BACKING = 1e6;
    /// A consent may not be open for longer than this.
    uint256 public constant MAX_CONSENT_TIME = 30 days;
    /// Whose daily budget of maintainer-paid gas sarrafs that were never
    /// certified share, all together (see {budgetOf}).
    address public constant NEW_SARRAFS = address(1);

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant JOIN_TYPEHASH =
        keccak256("JoinSarraf(address account,address sarraf,uint256 nonce,uint256 deadline)");
    /// ERC-6492: marks the signature of an account that is not deployed yet.
    bytes32 private constant UNDEPLOYED = 0x6492649264926492649264926492649264926492649264926492649264926492;
    uint256 private constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;
    mapping(address => uint256) internal _consentsCancelled;

    event NewSarrafGasSet(uint256 amount);
    event ConsentsCancelled(address indexed account);

    event MemberLeft(address indexed member, address indexed sarraf, address indexed nextSarraf);

    /// @notice Emitted on sponsor-initiated removal (extension event; not part
    /// of the frozen interface, which only defines Added/Rehomed).
    event MemberRemoved(address indexed member, address indexed sarraf);

    constructor(ISarrafRegistry sarrafRegistry_) {
        require(address(sarrafRegistry_) != address(0), "MemberRegistry: zero registry");
        sarrafRegistry = sarrafRegistry_;
        deployer = msg.sender;
    }

    function init(address reservePool_) external {
        require(msg.sender == deployer, "MemberRegistry: only deployer");
        require(reservePool == address(0), "MemberRegistry: already initialized");
        require(reservePool_ != address(0), "MemberRegistry: zero address");
        reservePool = reservePool_;
    }

    function initRecovery(address recovery_) external {
        require(msg.sender == deployer, "MemberRegistry: only deployer");
        require(recovery == address(0), "MemberRegistry: already initialized");
        require(recovery_ != address(0), "MemberRegistry: zero address");
        recovery = recovery_;
    }

    function initPaymaster(address paymaster_) external {
        require(msg.sender == deployer, "MemberRegistry: only deployer");
        require(paymaster == address(0), "MemberRegistry: already initialized");
        require(paymaster_ != address(0), "MemberRegistry: zero address");
        paymaster = paymaster_;
    }

    function initKyc(address kyc_) external {
        require(msg.sender == deployer, "MemberRegistry: only deployer");
        require(kyc == address(0), "MemberRegistry: already initialized");
        require(kyc_ != address(0), "MemberRegistry: zero address");
        kyc = kyc_;
    }

    /// @notice What the current sarraf checked about `member`: 1 the person,
    /// 2 also the shop; 0 when it is nobody's member.
    function kycLevelOf(address member) external view returns (uint8) {
        return kyc == address(0) ? 0 : IKyc(kyc).tierOf(member);
    }

    /// @notice The maintainer sets {newSarrafGas}.
    function setNewSarrafGas(uint256 amount) external {
        require(msg.sender == _status().maintainer(), "MemberRegistry: not maintainer");
        require(amount >= MIN_NEW_SARRAF_GAS && amount <= MAX_NEW_SARRAF_GAS, "MemberRegistry: gas out of range");
        newSarrafGas = amount;
        emit NewSarrafGasSet(amount);
    }

    function _status() internal view returns (ISarrafStatus) {
        return ISarrafStatus(address(sarrafRegistry));
    }

    // ---------------------------------------------------------------- joining

    /// @inheritdoc IMemberRegistry
    /// @dev For a certified sarraf backed above the line. A departed member,
    /// during its REJOIN_COOLDOWN, may only be added by the sarraf it named.
    /// Adding somebody records that the sarraf checked who they are: level 1
    /// here, or the level given to {addMemberWithLevel}. There is no
    /// membership without a level.
    function addMember(address member) external {
        addMemberWithLevel(member, 1);
    }

    /// @notice {addMember}, saying what the sarraf checked: 1 the person,
    /// 2 also the shop (its address and business).
    function addMemberWithLevel(address member, uint8 level) public {
        require(_status().isLive(msg.sender), "MemberRegistry: consent needed");
        _add(member, level);
    }

    /// @notice Add an account that signed {consentDigest} for the caller before
    /// `deadline`. Open to every sarraf that is not suspended; one without a
    /// live certification also needs {MIN_NEW_SARRAF_BACKING} in the pool and
    /// {newSarrafGas} in its tank. `signature`: a plain key's, a smart account's
    /// (ERC-1271), or that of one not deployed yet (ERC-6492), which this deploys.
    /// `level` is the sarraf's own statement ({addMemberWithLevel}).
    function addMemberWithConsent(address member, uint8 level, uint256 deadline, bytes calldata signature) external {
        ISarrafStatus status = _status();
        require(!status.isSuspended(msg.sender), "MemberRegistry: suspended");
        if (!status.isLive(msg.sender)) {
            require(status.backingNow(msg.sender) >= MIN_NEW_SARRAF_BACKING, "MemberRegistry: no USDT in the pool");
            require(
                paymaster != address(0) && IGasTank(paymaster).tankOf(msg.sender) >= newSarrafGas,
                "MemberRegistry: not enough gas"
            );
        }
        require(
            block.timestamp <= deadline && deadline <= block.timestamp + MAX_CONSENT_TIME,
            "MemberRegistry: consent expired"
        );
        require(
            _signed(member, consentDigest(member, msg.sender, deadline), signature), "MemberRegistry: bad consent"
        );
        _add(member, level);
    }

    /// @notice The EIP-712 digest `account` signs to join `sarraf`. It works
    /// once: the nonce moves on when a membership ends or the account cancels.
    function consentDigest(address account, address sarraf, uint256 deadline) public view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("Dovizir Member Registry"), keccak256("1"), block.chainid, address(this)
            )
        );
        bytes32 message = keccak256(abi.encode(JOIN_TYPEHASH, account, sarraf, consentNonceOf(account), deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, message));
    }

    /// Both parts only ever grow, so a past value never comes back.
    function consentNonceOf(address account) public view returns (uint256) {
        return membershipEpochOf[account] + _consentsCancelled[account];
    }

    /// @notice The caller takes back every consent it signed and nobody used.
    function cancelConsents() external {
        ++_consentsCancelled[msg.sender];
        emit ConsentsCancelled(msg.sender);
    }

    /// Whether `account` signed `digest`. The only call made with data from the
    /// signature goes to the app's account factory: this contract is trusted by
    /// the recovery module, so it must never call an address a stranger picked.
    function _signed(address account, bytes32 digest, bytes calldata signature) internal returns (bool) {
        uint256 n = signature.length;
        if (n >= 32 && bytes32(signature[n - 32:]) == UNDEPLOYED) {
            (address factory, bytes memory create, bytes memory inner) =
                abi.decode(signature[:n - 32], (address, bytes, bytes));
            if (account.code.length == 0) {
                require(
                    paymaster != address(0) && factory == IGasTank(paymaster).accountFactory(),
                    "MemberRegistry: unknown factory"
                );
                (bool made,) = factory.call(create);
                if (!made) return false;
            }
            return _contractSigned(account, digest, inner);
        }
        if (account.code.length != 0) return _contractSigned(account, digest, signature);
        if (n != 65) return false;
        bytes32 s = bytes32(signature[32:64]);
        if (uint256(s) > SECP256K1_HALF_N) return false;
        address signer = ecrecover(digest, uint8(signature[64]), bytes32(signature[0:32]), s);
        return signer != address(0) && signer == account;
    }

    function _contractSigned(address account, bytes32 digest, bytes memory signature) internal view returns (bool) {
        (bool ok, bytes memory ret) = account.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
        return account.code.length != 0 && ok && ret.length == 32
            && abi.decode(ret, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }

    function _add(address member, uint8 level) internal {
        require(member != address(0), "MemberRegistry: zero member");
        require(_sarrafOf[member] == address(0), "MemberRegistry: already sponsored");
        Exit memory e = exitOf[member];
        if (e.until != 0) {
            require(block.timestamp >= e.until || msg.sender == e.nextSarraf, "MemberRegistry: rejoin reserved");
            delete exitOf[member];
        }
        _sponsor(member, msg.sender);
        emit MemberAdded(member, msg.sender);
        require(kyc != address(0), "MemberRegistry: KYC not wired");
        IKyc(kyc).record(member, level);
    }

    /// @inheritdoc IMemberRegistry
    function removeMember(address member) external {
        require(_sarrafOf[member] == msg.sender, "MemberRegistry: caller not sponsor");
        delete _sarrafOf[member];
        removedBy[msg.sender][member] = true;
        --memberCount[msg.sender];
        ++membershipEpochOf[member];
        emit MemberRemoved(member, msg.sender);
    }

    /// @notice The member (msg.sender) leaves its sarraf. `nextSarraf` is the
    /// only sarraf that may add it back during REJOIN_COOLDOWN (0: nobody).
    /// What leaving does, and does not do:
    ///  - IOUs stay in the wallet and stay redeemable at their issuing sarraf
    ///    (ReservePool.redeem is not membership-gated);
    ///  - the handle (kept by the indexer, off chain) stays the member's but
    ///    stops resolving until it joins a sarraf again;
    ///  - KYC lapses: KycRegistry counts only the current sponsor's vouch;
    ///  - the recovery module clears the recoverer and cancels a pending
    ///    request; leaving reverts once a request is executing, so leaving is
    ///    never stronger than the veto it replaces.
    function leave(address nextSarraf) external {
        address sarraf = _sarrafOf[msg.sender];
        require(sarraf != address(0), "MemberRegistry: not a member");
        require(recovery != address(0), "MemberRegistry: recovery not wired");
        delete _sarrafOf[msg.sender];
        --memberCount[sarraf];
        ++membershipEpochOf[msg.sender];
        exitOf[msg.sender] = Exit(nextSarraf, uint64(block.timestamp + REJOIN_COOLDOWN));
        IRecoveryOnLeave(recovery).onLeave(msg.sender);
        emit MemberLeft(msg.sender, sarraf, nextSarraf);
    }

    /// @inheritdoc IMemberRegistry
    function rehome(address member, address newSarraf) external {
        require(msg.sender == reservePool, "MemberRegistry: only pool");
        address fromSarraf = _sarrafOf[member];
        require(fromSarraf != address(0), "MemberRegistry: not a member");
        require(newSarraf != address(0), "MemberRegistry: zero sarraf");
        --memberCount[fromSarraf];
        _sponsor(member, newSarraf);
        ++membershipEpochOf[member];
        if (recovery != address(0)) IRecoveryOnLeave(recovery).onMove(member, fromSarraf);
        emit MemberRehomed(member, fromSarraf, newSarraf);
    }

    /// @notice Pool-only ({ReservePool.migrate}): `holder` moved hawala from
    /// `fromSarraf` to `toSarraf`. `fromSarraf` loses its recovery power, even
    /// if it removed the member first. A member of `fromSarraf` leaves it. For
    /// an account without a sponsor that was a member before, `toSarraf` alone
    /// may add it for REJOIN_COOLDOWN (so the sarraf left cannot grab it back).
    function onMove(address holder, address fromSarraf, address toSarraf) external {
        require(msg.sender == reservePool, "MemberRegistry: only pool");
        if (recovery != address(0)) IRecoveryOnLeave(recovery).onMove(holder, fromSarraf);
        address sponsor = _sarrafOf[holder];
        if (sponsor == fromSarraf) {
            delete _sarrafOf[holder];
            --memberCount[fromSarraf];
            ++membershipEpochOf[holder];
            emit MemberLeft(holder, fromSarraf, toSarraf);
        } else if (sponsor != address(0) || membershipEpochOf[holder] == 0) {
            return; // another sarraf's member, or never anyone's
        }
        exitOf[holder] = Exit(toSarraf, uint64(block.timestamp + REJOIN_COOLDOWN));
    }

    /// @notice Which daily budget an op of `account` outside the ordinary
    /// quotas uses: that of its GROUP at its last sarraf. An account's place is
    /// the order in which that sarraf first took it in, kept for good; places 1,
    /// 2-3, 4-7, 8-15 and so on are the groups. So accounts a sarraf adds now
    /// cannot use up the budget of members in a full group, and the spoilers it
    /// put there earlier each run out of ops for good. N accounts make only
    /// about log2(N) groups, which bounds what the maintainer pays.
    /// What the MAINTAINER pays for accounts whose last sarraf was never
    /// certified comes out of ONE budget: becoming a sarraf costs almost
    /// nothing. Reads no clock (ERC-7562).
    function budgetOf(address account, bool maintainerPays) external view returns (address) {
        address sarraf = lastSarrafOf[account];
        if (maintainerPays && _status().firstCertifiedAt(sarraf) == 0) return NEW_SARRAFS;
        uint256 group;
        for (uint256 place = placeOf[sarraf][account]; place > 1; place >>= 1) ++group;
        return address(uint160(uint256(keccak256(abi.encode(sarraf, group)))));
    }

    /// @notice Whether `account` is, or ever was, `sarraf`'s member. A place is
    /// never taken back.
    function everMemberOf(address account, address sarraf) external view returns (bool) {
        return placeOf[sarraf][account] != 0;
    }

    /// @notice Whether `sarraf` has `account` as a member, or ever removed it:
    /// then it may not be drawn to judge that account's deal ({TomanEscrow}).
    /// Removing its customer does not make a sarraf a judge. A membership the
    /// account itself ended says nothing here: else a customer could join and
    /// leave honest sarrafs until only the judge it wants is left.
    function boundTo(address account, address sarraf) external view returns (bool) {
        return _sarrafOf[account] == sarraf || removedBy[sarraf][account];
    }

    /// `account` is now `sarraf`'s. Its place there is given once: removing it
    /// and adding it again does not move it to a later group.
    function _sponsor(address account, address sarraf) internal {
        _sarrafOf[account] = sarraf;
        lastSarrafOf[account] = sarraf;
        ++memberCount[sarraf];
        if (placeOf[sarraf][account] == 0) placeOf[sarraf][account] = ++placesGiven[sarraf];
    }

    /// @inheritdoc IMemberRegistry
    function sarrafOf(address member) external view returns (address) {
        return _sarrafOf[member];
    }

    /// @inheritdoc IMemberRegistry
    function isMember(address member) external view returns (bool) {
        return _sarrafOf[member] != address(0);
    }
}
