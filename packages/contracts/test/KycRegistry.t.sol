// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";

/// The KYC registry: who checked a member, at what level, when.
///
///   1  person   who they are            every member
///   2  shop     + address & business    online shops
///
/// Adding a member records its level in the same step, so there is no member
/// without one. Only the level lives on-chain; the documents stay with the
/// sarraf. Receiving hawala is not gated: anyone can be sent some.
contract KycRegistryTest is ArmBase {
    KycRegistry internal kyc;

    function setUp() public override {
        super.setUp();
        _certify(sarrafA);
        _certify(sarrafB);
        _addMember(sarrafA, memberA1);
        kyc = kycRegistry;
    }

    // ------------------------------------------------------------ attesting

    function test_sponsoringSarraf_attestsTheirMember() public {
        vm.prank(sarrafA);
        kyc.attest(memberA1, 1);

        assertEq(kyc.tierOf(memberA1), 1, "tier recorded");
        (uint8 tier, address by, uint64 at) = kyc.attestationOf(memberA1);
        assertEq(tier, 1);
        assertEq(by, sarrafA, "the voucher is on record");
        assertEq(at, uint64(block.timestamp), "and when they vouched");
    }

    // ------------------------------------------------- joining is the check

    function test_addingAMember_recordsItsLevel() public {
        assertEq(kyc.tierOf(memberA1), 1, "addMember: the person was checked");
        vm.prank(sarrafA);
        registry.addMemberWithLevel(memberA2, 2);
        assertEq(registry.kycLevelOf(memberA2), 2);
        (, address by, uint64 at) = kyc.attestationOf(memberA2);
        assertEq(by, sarrafA);
        assertEq(at, uint64(block.timestamp));
        assertEq(registry.kycLevelOf(outsider), 0, "nobody's member");
    }

    function test_noMembershipWithoutALevel() public {
        vm.startPrank(sarrafA);
        vm.expectRevert("Kyc: bad tier");
        registry.addMemberWithLevel(memberA2, 0);
        vm.expectRevert("Kyc: bad tier");
        registry.addMemberWithLevel(memberA2, 3);
        vm.expectRevert("Kyc: bad tier");
        kyc.attest(memberA1, 0);
        vm.stopPrank();
        assertEq(registry.sarrafOf(memberA2), address(0), "not added either");
    }

    /// A registry without the KYC one adds nobody, rather than adding unchecked.
    function test_unwired_addsNobody() public {
        MemberRegistry bare = new MemberRegistry(sarrafRegistry);
        vm.prank(sarrafA);
        vm.expectRevert("MemberRegistry: KYC not wired");
        bare.addMember(memberA2);
        assertEq(bare.kycLevelOf(memberA2), 0);
    }

    function test_onlyTheMemberRegistryRecords() public {
        vm.prank(sarrafA);
        vm.expectRevert("Kyc: only the member registry");
        kyc.record(memberA1, 2);
        vm.prank(outsider);
        vm.expectRevert("MemberRegistry: only deployer");
        registry.initKyc(outsider);
        vm.expectRevert("MemberRegistry: already initialized");
        registry.initKyc(outsider);
    }

    /// Losing the membership (and with it the level) never holds the money.
    function test_withoutMembership_holderStillSendsAndRedeems() public {
        vm.prank(sarrafA);
        pool.issue(memberA1, 100e6);
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        assertEq(kyc.tierOf(memberA1), 0);
        vm.startPrank(memberA1);
        iou.safeTransferFrom(memberA1, outsider, _id(sarrafA), 10e6, "");
        pool.redeem(sarrafA, 40e6);
        vm.stopPrank();
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        vm.prank(memberA1);
        pool.migrate(sarrafA, sarrafB, 50e6);
        assertEq(iou.balanceOf(memberA1, _id(sarrafB)), 50e6);
    }

    /// Accountability is the whole point: only the sarraf who SPONSORS a
    /// member may vouch for them — tier 1 losses land on the voucher.
    function test_otherSarraf_cannotAttest() public {
        vm.prank(sarrafB);
        vm.expectRevert(bytes("Kyc: not their sarraf"));
        kyc.attest(memberA1, 1);
    }

    function test_nonSarraf_cannotAttest() public {
        vm.prank(outsider);
        vm.expectRevert(bytes("Kyc: not their sarraf"));
        kyc.attest(memberA1, 1);
    }

    /// Every sarraf checks its own customers, certified or not.
    function test_decertifiedSarraf_stillAttests() public {
        _decertify(sarrafA);
        vm.prank(sarrafA);
        kyc.attest(memberA1, 1);
        assertEq(kyc.tierOf(memberA1), 1);
    }

    /// Suspension is the maintainer's lever: it stops vouching, never lowering.
    function test_suspendedSarraf_mayLowerButNotRaise() public {
        vm.prank(sarrafA);
        kyc.attest(memberA1, 2);
        vm.mockCall(address(sarrafRegistry), abi.encodeCall(sarrafRegistry.isSuspended, (sarrafA)), abi.encode(true));
        vm.startPrank(sarrafA);
        kyc.attest(memberA1, 1);
        vm.expectRevert("Kyc: suspended");
        kyc.attest(memberA1, 2);
        vm.stopPrank();
        assertEq(kyc.tierOf(memberA1), 1);
    }

    function test_tierAboveShop_rejected() public {
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Kyc: bad tier"));
        kyc.attest(memberA1, 3);
    }

    // ----------------------------------------------------------- downgrades

    function test_sarraf_mayDowngrade() public {
        vm.startPrank(sarrafA);
        kyc.attest(memberA1, 2);
        kyc.attest(memberA1, 1); // KYC expiry, a failed re-check, fraud
        vm.stopPrank();
        assertEq(kyc.tierOf(memberA1), 1, "downgrade is a normal attestation");
    }

    function test_reattestation_updatesTimestampAndVoucher() public {
        vm.prank(sarrafA);
        kyc.attest(memberA1, 1);
        vm.warp(block.timestamp + 365 days);
        vm.prank(sarrafA);
        kyc.attest(memberA1, 1); // annual re-verification
        (, , uint64 at) = kyc.attestationOf(memberA1);
        assertEq(at, uint64(block.timestamp), "re-attestation refreshes the clock");
    }

    // -------------------------------------------------------------- nothing
    // resembling PII can even be expressed: the interface takes an address and
    // a number. This test exists as documentation of that boundary.

    function test_interfaceCarriesNoPii() public {
        vm.prank(sarrafA);
        kyc.attest(memberA1, 2);
        (uint8 tier, address by, uint64 at) = kyc.attestationOf(memberA1);
        // The complete on-chain record: level, voucher, timestamp. Nothing else
        // exists to leak.
        assertEq(tier, 2);
        assertEq(by, sarrafA);
        assertGt(at, 0);
    }
}
