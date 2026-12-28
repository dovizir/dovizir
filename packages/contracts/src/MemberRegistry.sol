// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IMemberRegistry, ISarrafRegistry} from "dovizir-acceptance/interfaces/IDovizir.sol";

/// {SarrafRegistry.isLive}: certified and backed above the line right now.
interface ILiveSarraf {
    function isLive(address sarraf) external view returns (bool);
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
///  - onboarding is Sarraf-initiated and requires the caller to be CERTIFIED
///    and backed above the line right now;
///  - a member belongs to exactly one sponsoring Sarraf at a time;
///  - removal only by the current sponsor;
///  - a member who moves hawala away from its sponsor ({onMove}, from the
///    ReservePool's migrate) stops being a member. A move makes nobody a
///    member: the sarraf moved to adds the account if it accepts it;
///  - {rehome} stays in the frozen interface (pool-only); the pool no longer
///    calls it.
/// Extension (not in the frozen interface): a member may {leave} its sarraf.
/// Joining needs no consent (frozen addMember), so leaving is the member's
/// way out of a sponsor it did not choose. After leaving, for REJOIN_COOLDOWN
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

    /// @inheritdoc IMemberRegistry
    /// @dev Unchanged for an address that never left. A departed member, during
    /// its REJOIN_COOLDOWN, may only be added by the sarraf it named.
    function addMember(address member) external {
        require(sarrafRegistry.isCertified(msg.sender), "MemberRegistry: caller not certified");
        require(ILiveSarraf(address(sarrafRegistry)).isLive(msg.sender), "MemberRegistry: backing too low");
        require(member != address(0), "MemberRegistry: zero member");
        require(_sarrafOf[member] == address(0), "MemberRegistry: already sponsored");
        Exit memory e = exitOf[member];
        if (e.until != 0) {
            require(block.timestamp >= e.until || msg.sender == e.nextSarraf, "MemberRegistry: rejoin reserved");
            delete exitOf[member];
        }
        _sarrafOf[member] = msg.sender;
        ++memberCount[msg.sender];
        emit MemberAdded(member, msg.sender);
    }

    /// @inheritdoc IMemberRegistry
    function removeMember(address member) external {
        require(_sarrafOf[member] == msg.sender, "MemberRegistry: caller not sponsor");
        delete _sarrafOf[member];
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
        _sarrafOf[member] = newSarraf;
        --memberCount[fromSarraf];
        ++memberCount[newSarraf];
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

    /// @inheritdoc IMemberRegistry
    function sarrafOf(address member) external view returns (address) {
        return _sarrafOf[member];
    }

    /// @inheritdoc IMemberRegistry
    function isMember(address member) external view returns (bool) {
        return _sarrafOf[member] != address(0);
    }
}
