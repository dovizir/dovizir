// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MemberRegistry} from "./MemberRegistry.sol";
import {SarrafRegistry} from "./SarrafRegistry.sol";

/// @title KycRegistry — attestation levels, never documents
/// @notice The on-chain footprint of the KYC tier model (mvp.md):
///
///   1  person          who they are (ID)              every member
///   2  shop            + address & business checks    online shops
///
/// Every member has one: {MemberRegistry} records it in the step that adds the
/// account, so nobody is a member before its sarraf checked it. 0 means
/// "nobody's member". After a move the old sarraf's word no longer counts and
/// the new one gives its own.
///
/// What is stored is WHO vouched, at WHAT level, WHEN — three words. The
/// documents behind an attestation stay with the sarraf and their chosen
/// provider (§4: the interface is pluggable, the accountability is not).
/// Publishing them on a public chain would be the privacy failure this
/// protocol exists to avoid, so the interface cannot even express PII.
///
/// Accountability: only the sarraf who SPONSORS a member may vouch for them,
/// certified or not: a new sarraf checks its own customers too. A suspended one
/// (the maintainer's lever) may lower a level but not raise it. Tier-1 losses
/// land on the voucher.
///
/// Enforcement of tier ceilings is desk/app-side in the pilot. The frozen
/// token interfaces cannot gain KYC gates without breaking the referee suite;
/// that is a deliberate boundary.
contract KycRegistry {
    uint8 public constant MAX_TIER = 2;

    struct Attestation {
        uint8 tier;
        address by;
        uint64 at;
        uint32 epoch; // MemberRegistry.membershipEpochOf at attestation (same slot)
    }

    MemberRegistry public immutable memberRegistry;
    SarrafRegistry public immutable sarrafRegistry;

    mapping(address => Attestation) internal _attestations;

    event Attested(address indexed member, uint8 tier, address indexed by);

    constructor(MemberRegistry memberRegistry_, SarrafRegistry sarrafRegistry_) {
        memberRegistry = memberRegistry_;
        sarrafRegistry = sarrafRegistry_;
    }

    /// @notice Vouch for a member at `tier`. Downgrades are ordinary
    /// attestations — KYC expires, re-checks fail, fraud emerges — and a
    /// re-attestation at the same tier refreshes the timestamp (annual
    /// re-verification leaves a visible trail).
    ///
    /// Level 0 cannot be set: a member always has a level, so a sarraf that no
    /// longer stands behind one removes it (MemberRegistry.removeMember).
    function attest(address member, uint8 tier) external {
        require(memberRegistry.sarrafOf(member) == msg.sender, "Kyc: not their sarraf");
        require(tier <= tierOf(member) || !sarrafRegistry.isSuspended(msg.sender), "Kyc: suspended");
        _record(member, tier, msg.sender);
    }

    /// @notice The level a sarraf gives an account while adding it: part of
    /// that same step, so only the member registry calls this.
    function record(address member, uint8 tier) external {
        require(msg.sender == address(memberRegistry), "Kyc: only the member registry");
        _record(member, tier, memberRegistry.sarrafOf(member));
    }

    function _record(address member, uint8 tier, address by) internal {
        require(tier != 0 && tier <= MAX_TIER, "Kyc: bad tier");
        _attestations[member] = Attestation({
            tier: tier,
            by: by,
            at: uint64(block.timestamp),
            epoch: uint32(memberRegistry.membershipEpochOf(member))
        });
        emit Attested(member, tier, by);
    }

    /// @notice A member's current tier: 1 or 2. 0: nobody's member, so not
    /// checked by anyone.
    /// Only the CURRENT sponsor's vouch counts (audit 2026-12 A3): after a
    /// removal or a migration the old voucher's word lapses, and a sarraf that
    /// picks the member up starts from 0 until it attests itself.
    /// The vouch also lapses when the membership it was made in ends, even if
    /// the same sarraf adds the member back (MemberRegistry.membershipEpochOf).
    /// attestationOf still returns the last record, whoever made it.
    function tierOf(address member) public view returns (uint8) {
        Attestation storage a = _attestations[member];
        // ...and only within the membership it was made in: a remove + re-add
        // (or leave + rejoin) by the same sarraf starts from 0 again.
        return a.by != address(0) && a.by == memberRegistry.sarrafOf(member)
            && a.epoch == uint32(memberRegistry.membershipEpochOf(member)) ? a.tier : 0;
    }

    function attestationOf(address member)
        external
        view
        returns (uint8 tier, address by, uint64 at)
    {
        Attestation storage a = _attestations[member];
        return (a.tier, a.by, a.at);
    }
}
