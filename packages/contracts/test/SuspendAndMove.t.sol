// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";

/// Moving to another sarraf is always free; suspension takes 7 days' notice,
/// stops what a sarraf can do and nothing a member can do.
contract SuspendAndMoveTest is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal a = makeAddr("sarrafA");
    address internal b = makeAddr("sarrafB");
    address internal member = makeAddr("member");
    address internal maintainer = makeAddr("maintainer");

    uint256 internal constant HELD = 2_000e6;

    event SuspensionAnnounced(address indexed sarraf, uint64 from, string reason);
    event SuspensionLifted(address indexed sarraf);

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        // Plain-key actors can never register words: assumed unless a test says otherwise.
        _words(true);
        _dep(a, 10_000e6);
        _dep(b, 10_000e6);
        vm.warp(block.timestamp + 7 days);
        _certify(a);
        _certify(b);
        vm.startPrank(a);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, HELD);
        vm.stopPrank();
    }

    function _words(bool has) internal {
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(has));
    }

    function _dep(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who) internal {
        vm.startPrank(who);
        Business.evaluate(v.sarrafRegistry);
        v.sarrafRegistry.setAccepting(true);
        vm.stopPrank();
    }

    function _bal(address who, address sarraf) internal view returns (uint256) {
        return v.iou.balanceOf(who, uint256(uint160(sarraf)));
    }

    function _move(address from, address to, uint256 amount) internal {
        vm.prank(member);
        v.pool.migrate(from, to, amount);
    }

    function _suspend(address sarraf) internal {
        vm.prank(maintainer);
        v.sarrafRegistry.suspend(sarraf, "did not pay out");
    }

    // ------------------------------------------------------------- free moving

    function test_move_fromACertifiedSarraf_oneToOne_noFee_endsMembership() public {
        uint256 poolUsdt = usdt.balanceOf(address(v.pool));
        uint256 held = v.iou.totalBalanceOf(member);
        _move(a, b, HELD);
        assertEq(_bal(member, a), 0);
        assertEq(_bal(member, b), HELD, "1:1");
        assertEq(v.iou.totalBalanceOf(member), held);
        assertEq(usdt.balanceOf(address(v.pool)), poolUsdt, "no fee leaves");
        assertEq(v.pool.backingOf(a), 8_000e6);
        assertEq(v.pool.backingOf(b), 12_000e6);
        assertEq(v.memberRegistry.sarrafOf(member), address(0), "nobody joins by moving");
        assertEq(v.memberRegistry.memberCount(a), 0);
        assertEq(v.memberRegistry.memberCount(b), 0);
        vm.prank(a); // the sarraf left cannot grab it back
        vm.expectRevert("MemberRegistry: rejoin reserved");
        v.memberRegistry.addMember(member);
        vm.prank(b); // the one moved to approves
        v.memberRegistry.addMember(member);
        assertEq(v.memberRegistry.sarrafOf(member), b);
    }

    function test_move_again_beforeApproval_reservesForTheNewTarget() public {
        _move(a, b, HELD);
        _move(b, a, HELD);
        vm.prank(b);
        vm.expectRevert("MemberRegistry: rejoin reserved");
        v.memberRegistry.addMember(member);
        vm.prank(a);
        v.memberRegistry.addMember(member);
    }

    /// Review F4: removed just before the move, the old sarraf still loses
    /// its recovery power.
    function test_removedThenMoved_dropsTheOldSarrafsRecovery() public {
        vm.prank(member);
        v.recoveryModule.setRecoverer(a);
        vm.prank(a);
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.prank(a);
        v.memberRegistry.removeMember(member);
        _move(a, b, HELD);
        assertEq(v.recoveryModule.recovererOf(member), address(0));
        assertEq(v.recoveryModule.requestOf(member).readyAt, 0);
        vm.prank(a);
        vm.expectRevert("MemberRegistry: rejoin reserved");
        v.memberRegistry.addMember(member);
    }

    function test_move_holderWhoIsNotAMember() public {
        vm.prank(member);
        v.memberRegistry.leave(address(0));
        _move(a, b, HELD);
        assertEq(_bal(member, b), HELD);
        assertEq(v.memberRegistry.sarrafOf(member), address(0), "not rehomed");
    }

    function test_move_refusals() public {
        vm.startPrank(member);
        vm.expectRevert("ReservePool: same sarraf");
        v.pool.migrate(a, a, 1e6);
        vm.expectRevert("IouToken: burn exceeds balance");
        v.pool.migrate(a, b, HELD + 1);
        vm.expectRevert("ReservePool: toSarraf not certified");
        v.pool.migrate(a, makeAddr("nobody"), 1e6);
        vm.stopPrank();
        vm.prank(a);
        vm.expectRevert("ReservePool: own tranche");
        v.pool.migrate(a, b, 1e6);
        // b's backing drops under the line: it cannot take anyone in
        vm.warp(block.timestamp + 1 days);
        vm.prank(b);
        v.pool.redeem(b, 6_000e6);
        vm.expectRevert("ReservePool: toSarraf backing too low");
        _move(a, b, 1e6);
    }

    function test_move_waitsForAPause_likeEverything() public {
        vm.prank(maintainer);
        v.guard.pause();
        vm.expectRevert("Guard: paused");
        _move(a, b, 1e6);
        vm.warp(block.timestamp + 72 hours);
        _move(a, b, 1e6);
    }

    function test_move_isNoInflow_soNeitherCapNorWordsStopIt() public {
        vm.prank(maintainer);
        v.guard.setDefaultWalletCap(1e6);
        _words(false); // the member holds 2,000 and has no recovery words (e.g. removed them)
        _move(a, b, HELD);
        assertEq(_bal(member, b), HELD);
    }

    function test_move_dropsTheOldSarrafsRecovery_andMovingBackDoesNotReArmIt() public {
        vm.prank(member);
        v.recoveryModule.setRecoverer(a);
        vm.prank(a);
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
        _move(a, b, HELD);
        assertEq(v.recoveryModule.recovererOf(member), address(0));
        assertEq(v.recoveryModule.requestOf(member).readyAt, 0);
        _move(b, a, HELD);
        vm.prank(a);
        v.memberRegistry.addMember(member);
        vm.warp(block.timestamp + 72 hours);
        vm.expectRevert("Recovery: no request");
        v.recoveryModule.execute(member);
    }

    function test_retranche_onlyThePool() public {
        vm.expectRevert("IouToken: not authorized");
        v.iou.retranche(member, uint256(uint160(a)), uint256(uint160(b)), 1);
    }

    // -------------------------------------------------------------- suspension

    function test_suspend_onlyTheMaintainer_andOnlyOnce() public {
        vm.expectRevert("SarrafRegistry: not maintainer");
        v.sarrafRegistry.suspend(a, "x");
        vm.expectRevert("SarrafRegistry: not maintainer");
        v.sarrafRegistry.unsuspend(a);
        vm.startPrank(maintainer);
        vm.expectRevert("SarrafRegistry: bad suspension");
        v.sarrafRegistry.suspend(a, "");
        vm.expectRevert("SarrafRegistry: not suspended");
        v.sarrafRegistry.unsuspend(a);
        v.sarrafRegistry.suspend(a, "x");
        vm.expectRevert("SarrafRegistry: already announced");
        v.sarrafRegistry.suspend(a, "y");
        vm.stopPrank();
    }

    function test_suspend_sevenDaysNotice_thenNotLive_liftedAtOnce() public {
        vm.expectEmit(true, false, false, true, address(v.sarrafRegistry));
        emit SuspensionAnnounced(a, uint64(block.timestamp + 7 days), "did not pay out");
        _suspend(a);
        vm.warp(block.timestamp + 7 days - 1);
        assertFalse(v.sarrafRegistry.isSuspended(a));
        assertTrue(v.sarrafRegistry.isLive(a));
        vm.prank(a);
        v.pool.issue(member, 1e6); // business as usual during the notice
        vm.warp(block.timestamp + 1);
        assertTrue(v.sarrafRegistry.isSuspended(a));
        assertFalse(v.sarrafRegistry.isLive(a));
        assertTrue(v.sarrafRegistry.isCertified(a), "certification is another matter");
        vm.expectEmit(true, false, false, false, address(v.sarrafRegistry));
        emit SuspensionLifted(a);
        vm.prank(maintainer);
        v.sarrafRegistry.unsuspend(a);
        assertTrue(v.sarrafRegistry.isLive(a));
    }

    function test_suspend_canBeCancelledBeforeItApplies() public {
        _suspend(a);
        vm.prank(maintainer);
        v.sarrafRegistry.unsuspend(a);
        vm.warp(block.timestamp + 30 days);
        assertTrue(v.sarrafRegistry.isLive(a));
    }

    function test_suspended_cannotAddHandOutRecoverOrReceive() public {
        vm.prank(member);
        v.recoveryModule.setRecoverer(a);
        _suspend(a);
        vm.warp(block.timestamp + 7 days);
        address other = makeAddr("other");
        vm.startPrank(a);
        vm.expectRevert("MemberRegistry: consent needed");
        v.memberRegistry.addMember(other);
        vm.expectRevert("MemberRegistry: suspended");
        v.memberRegistry.addMemberWithConsent(other, 1, block.timestamp + 1, "");
        vm.expectRevert("ReservePool: suspended");
        v.pool.issue(member, 1e6);
        vm.expectRevert("ReservePool: suspended");
        v.iou.safeTransferFrom(a, member, uint256(uint160(a)), 1e6, "");
        vm.expectRevert("Recovery: backing too low");
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.stopPrank();
        vm.startPrank(member);
        v.pool.migrate(a, b, 1e6);
        vm.stopPrank();
        vm.expectRevert("ReservePool: toSarraf suspended");
        _move(b, a, 1e6);
    }

    /// Review F3: a recovery filed before the suspension still completes, so
    /// a suspension cannot strand a member who lost a phone.
    function test_suspended_recoveryFiledBeforeStillExecutes_noNewOne() public {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(bytes32(uint256(0xA1)), bytes32(uint256(0xA2)));
        owners[1] = abi.encode(address(v.recoveryModule));
        MockSmartAccount acct = new MockSmartAccount(owners);
        vm.prank(a);
        v.memberRegistry.addMember(address(acct));
        vm.prank(address(acct));
        v.recoveryModule.setRecoverer(a);
        _suspend(a);
        vm.warp(block.timestamp + 6 days);
        vm.prank(a);
        v.recoveryModule.initiate(address(acct), bytes32(uint256(1)), bytes32(uint256(2)));
        vm.warp(block.timestamp + 72 hours);
        assertTrue(v.sarrafRegistry.isSuspended(a));
        assertTrue(v.recoveryModule.execute(address(acct)));
        assertTrue(acct.isOwnerPublicKey(bytes32(uint256(1)), bytes32(uint256(2))));
        vm.prank(a);
        vm.expectRevert("Recovery: backing too low");
        v.recoveryModule.initiate(address(acct), bytes32(uint256(3)), bytes32(uint256(4)));
    }

    function test_suspended_membersAndMoneyAreUntouched() public {
        _suspend(a);
        vm.warp(block.timestamp + 7 days);
        uint256 backing = v.pool.backingOf(a);
        assertEq(backing, 10_000e6);
        uint256 id = uint256(uint160(a));
        address friend = makeAddr("friend");
        vm.startPrank(member);
        v.iou.safeTransferFrom(member, friend, id, 100e6, ""); // send
        v.pool.redeem(a, 100e6); // cash out on chain
        v.iou.safeTransferFrom(member, a, id, 100e6, ""); // pay the desk
        v.memberRegistry.leave(address(0));
        v.pool.migrate(a, b, 100e6); // move
        vm.stopPrank();
        // the desk keeps its own money too
        vm.prank(a);
        v.pool.redeem(a, 1_000e6);
    }
}
