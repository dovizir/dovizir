// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {HandleRegistry} from "../src/HandleRegistry.sol";
import {
    DovizirPaymaster,
    UserOperation,
    IEntryPointV06,
    IMembership,
    ICertification,
    IRecoveryRequests
} from "../src/DovizirPaymaster.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";

/// MemberRegistry.leave (decision: member consent, audit 2026-12 item 2).
/// Joining needs no consent (frozen addMember); leave() is the exit.
contract MemberLeaveTest is ArmBase {
    RecoveryModule internal rec;
    KycRegistry internal kyc;
    HandleRegistry internal handles;
    DovizirPaymaster internal pm;
    MockSmartAccount internal acct;
    address internal sarrafC;
    address internal ep = makeAddr("entrypoint");
    uint256 constant MAXCOST = 0.001 ether;
    bytes32 constant NEW_X = bytes32(uint256(0xB1));
    bytes32 constant NEW_Y = bytes32(uint256(0xB2));

    event MemberLeft(address indexed member, address indexed sarraf, address indexed nextSarraf);
    event RecoveryCancelled(address indexed account);
    event RecovererSet(address indexed account, address indexed sarraf);

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry);
        registry.initRecovery(address(rec));
        kyc = new KycRegistry(registry, sarrafRegistry);
        handles = new HandleRegistry(registry);
        address[] memory targets = new address[](2);
        targets[0] = address(rec);
        targets[1] = address(registry);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(ep),
                owner: makeAddr("maintainer"),
                accountFactory: makeAddr("cbFactory"),
                members: IMembership(address(registry)),
                sarrafs: ICertification(address(sarrafRegistry)),
                recovery: IRecoveryRequests(address(rec)),
                usdt: address(usdt),
                opsPerDay: 3,
                sarrafOpsPerDay: 10,
                maxCostPerOp: MAXCOST,
                maxPreVerificationGas: 400_000,
                maxVerificationGasLimit: 1_500_000,
                maxCallGasLimit: 1_000_000,
                maxFeePerGas: 0.5 gwei,
                maxPriorityFeePerGas: 0.01 gwei,
                courier: address(0)
            }),
            targets
        );
        sarrafC = makeAddr("sarrafC");
        _certify(sarrafA);
        _certify(sarrafB);
        _certify(sarrafC);

        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(bytes32(uint256(0xA1)), bytes32(uint256(0xA2)));
        owners[1] = abi.encode(address(rec));
        acct = new MockSmartAccount(owners);
        // sarrafA grabbed the address first (no consent needed to join)
        _addMember(sarrafA, address(acct));
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA);
    }

    function _leave(address next) internal {
        vm.prank(address(acct));
        registry.leave(next);
    }

    // ------------------------------------------------------------- basics

    function test_leave_endsMembership_andEmits() public {
        vm.expectEmit(true, true, true, true, address(registry));
        emit MemberLeft(address(acct), sarrafA, sarrafB);
        _leave(sarrafB);
        assertFalse(registry.isMember(address(acct)));
        assertEq(registry.sarrafOf(address(acct)), address(0));
        (address next, uint64 until) = registry.exitOf(address(acct));
        assertEq(next, sarrafB);
        assertEq(until, block.timestamp + registry.REJOIN_COOLDOWN());
    }

    function test_leave_nonMember_reverts() public {
        vm.prank(outsider);
        vm.expectRevert(bytes("MemberRegistry: not a member"));
        registry.leave(address(0));
    }

    function test_leave_unwired_failsClosed() public {
        MemberRegistry bare = new MemberRegistry(sarrafRegistry);
        vm.prank(sarrafA);
        bare.addMember(memberA1);
        vm.prank(memberA1);
        vm.expectRevert(bytes("MemberRegistry: recovery not wired"));
        bare.leave(address(0));
    }

    function test_initRecovery_onceAndDeployerOnly() public {
        vm.prank(outsider);
        vm.expectRevert(bytes("MemberRegistry: only deployer"));
        registry.initRecovery(outsider);
        vm.expectRevert(bytes("MemberRegistry: already initialized"));
        registry.initRecovery(outsider);
    }

    function test_onLeave_onlyRegistry() public {
        vm.prank(address(acct));
        vm.expectRevert(bytes("Recovery: only registry"));
        rec.onLeave(address(acct));
    }

    // ------------------------------------------------------ rejoin window

    function test_rejoin_namedSarraf_immediately_othersBlocked() public {
        _leave(sarrafB);
        vm.prank(sarrafA);
        vm.expectRevert(bytes("MemberRegistry: rejoin reserved"));
        registry.addMember(address(acct)); // the grabber cannot re-grab
        vm.prank(sarrafC);
        vm.expectRevert(bytes("MemberRegistry: rejoin reserved"));
        registry.addMember(address(acct));
        vm.prank(sarrafB);
        registry.addMember(address(acct));
        assertEq(registry.sarrafOf(address(acct)), sarrafB);
        (, uint64 until) = registry.exitOf(address(acct));
        assertEq(until, 0, "exit record consumed");
    }

    function test_rejoin_noneNamed_openAfterCooldown() public {
        _leave(address(0));
        vm.warp(block.timestamp + registry.REJOIN_COOLDOWN() - 1);
        vm.prank(sarrafB);
        vm.expectRevert(bytes("MemberRegistry: rejoin reserved"));
        registry.addMember(address(acct));
        vm.warp(block.timestamp + 1);
        vm.prank(sarrafC);
        registry.addMember(address(acct)); // back to the frozen open model
        assertEq(registry.sarrafOf(address(acct)), sarrafC);
    }

    function test_neverLeft_addMemberUnchanged() public {
        vm.prank(sarrafB);
        registry.addMember(memberA2);
        assertEq(registry.sarrafOf(memberA2), sarrafB);
    }

    // ------------------------------------------------------------ recovery

    function test_leave_clearsRecoverer() public {
        vm.expectEmit(true, true, false, false, address(rec));
        emit RecovererSet(address(acct), address(0));
        _leave(address(0));
        assertEq(rec.recovererOf(address(acct)), address(0));
    }

    function test_leave_cancelsPendingRecovery() public {
        vm.prank(sarrafA);
        rec.initiate(address(acct), NEW_X, NEW_Y);
        vm.expectEmit(true, false, false, false, address(rec));
        emit RecoveryCancelled(address(acct));
        _leave(sarrafB);
        assertEq(rec.requestOf(address(acct)).readyAt, 0, "request gone");
        // ...so it can never execute, even if the account comes back
        vm.warp(block.timestamp + 4 days);
        vm.prank(sarrafA);
        registry.addMember(address(acct)); // cooldown over
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
    }

    /// Past the veto window the leave cannot abort a recovery a veto no longer could.
    function test_leave_blockedWhileRecoveryExecuting() public {
        uint256 extra = rec.CHUNK() + 10;
        vm.startPrank(address(acct));
        for (uint256 i; i < extra; ++i) acct.addOwnerAddress(address(uint160(0x10000 + i)));
        vm.stopPrank();
        vm.prank(sarrafA);
        rec.initiate(address(acct), NEW_X, NEW_Y);
        vm.warp(block.timestamp + rec.DELAY());
        assertFalse(rec.execute(address(acct)), "first chunk only");
        vm.prank(address(acct));
        vm.expectRevert(bytes("Recovery: executing"));
        registry.leave(address(0));
        assertTrue(registry.isMember(address(acct)));
    }

    /// Rejoining the same sarraf does not revive the opt-in: recovery needs a
    /// fresh setRecoverer by the account, then a fresh 72h clock.
    function test_rejoin_sameSarraf_needsFreshOptIn() public {
        _leave(sarrafA);
        vm.prank(sarrafA);
        registry.addMember(address(acct));
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: not chosen by the account"));
        rec.initiate(address(acct), NEW_X, NEW_Y);
    }

    /// #79: leave goes through the same cancel-pending path as an opt-out,
    /// including a request already past its delay (not yet executing).
    function test_leave_duringPendingRecovery_pastDelay_cancels() public {
        vm.prank(sarrafA);
        rec.initiate(address(acct), NEW_X, NEW_Y);
        vm.warp(block.timestamp + rec.DELAY() + 1);
        _leave(sarrafA);
        assertEq(rec.requestOf(address(acct)).readyAt, 0, "cancelled");
        vm.prank(sarrafA);
        registry.addMember(address(acct));
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA); // re-opt-in must not re-arm anything
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
    }

    function test_kyc_removeAndReAdd_bySameSarraf_doesNotRevive() public {
        vm.prank(sarrafA);
        kyc.attest(address(acct), 2);
        assertEq(kyc.tierOf(address(acct)), 2);
        vm.prank(sarrafA);
        registry.removeMember(address(acct));
        vm.prank(sarrafA);
        registry.addMember(address(acct));
        assertEq(kyc.tierOf(address(acct)), 0, "new membership, no old vouch");
        vm.prank(sarrafA);
        kyc.attest(address(acct), 1);
        assertEq(kyc.tierOf(address(acct)), 1, "re-attested");
    }

    function test_kyc_leaveAndRejoin_sameSarraf_doesNotRevive() public {
        vm.prank(sarrafA);
        kyc.attest(address(acct), 1);
        _leave(sarrafA);
        vm.prank(sarrafA);
        registry.addMember(address(acct));
        assertEq(kyc.tierOf(address(acct)), 0);
    }

    // -------------------------------------------------- kyc, handle, iou

    function test_leave_kycLapses() public {
        vm.prank(sarrafA);
        kyc.attest(address(acct), 1);
        assertEq(kyc.tierOf(address(acct)), 1);
        _leave(sarrafB);
        assertEq(kyc.tierOf(address(acct)), 0, "vouch lapses with sponsorship");
        vm.prank(sarrafB);
        registry.addMember(address(acct));
        assertEq(kyc.tierOf(address(acct)), 0, "new sarraf starts from 0");
    }

    function test_leave_handleStopsResolving_resumesOnRejoin() public {
        vm.prank(address(acct));
        handles.claim("ali-shop");
        _leave(sarrafB);
        assertEq(handles.resolve("ali-shop"), address(0), "no payments while sponsorless");
        assertEq(handles.handleOf(address(acct)), "ali-shop", "still the member's");
        vm.prank(sarrafB);
        registry.addMember(address(acct));
        assertEq(handles.resolve("ali-shop"), address(acct));
    }

    function test_leave_iouStaysRedeemableAtIssuer() public {
        _addMember(sarrafA, memberA1); // an EOA holder (the mock account has no 1155 hook)
        _issueBacked(sarrafA, memberA1, 100e6);
        vm.prank(memberA1);
        registry.leave(address(0));
        assertEq(iou.balanceOf(memberA1, _id(sarrafA)), 100e6);
        vm.prank(memberA1);
        pool.redeem(sarrafA, 100e6);
        assertGt(usdt.balanceOf(memberA1), 0, "redeemed after leaving");
        assertEq(iou.balanceOf(memberA1, _id(sarrafA)), 0);
    }

    // ------------------------------------------------------------ paymaster

    function _leaveOp() internal view returns (UserOperation memory op) {
        op.sender = address(acct);
        op.callData = abi.encodeWithSelector(
            bytes4(0xb61d27f6), address(registry), 0, abi.encodeCall(MemberRegistry.leave, (sarrafB))
        );
    }

    /// leave() is an ordinary member op: sponsored, and counted against the
    /// member's AND its sarraf's budgets (an unbudgeted exit would be a new
    /// free-gas line for Sybil members, the A1 pattern).
    function test_paymaster_sponsorsLeave_withinQuotas() public {
        vm.prank(ep);
        (bytes memory ctx, uint256 vd) = pm.validatePaymasterUserOp(_leaveOp(), bytes32(0), MAXCOST);
        assertEq(vd, 0);
        (address s, address sf) = abi.decode(ctx, (address, address));
        assertEq(s, address(acct));
        assertEq(sf, sarrafA, "charged to the sarraf being left");
        (, uint64 count,) = pm.usageOf(address(acct));
        assertEq(count, 1);
        (, uint64 scount,) = pm.sarrafUsageOf(sarrafA);
        assertEq(scount, 1);
    }

    /// After leaving, nothing is sponsored until a sarraf adds the account again.
    function test_paymaster_exMember_notSponsored() public {
        _leave(sarrafB);
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: not a member"));
        pm.validatePaymasterUserOp(_leaveOp(), bytes32(0), MAXCOST);
    }
}
