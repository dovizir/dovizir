// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {SarrafRegistry} from "../src/SarrafRegistry.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Certified = the average in the pool AND a checked business.
contract BusinessApprovalTest is Test {
    DeployV1.V1 internal v;
    SarrafRegistry internal reg;
    MockUsdt internal usdt;
    address internal approver = makeAddr("approver");
    address internal maintainer = makeAddr("maintainer");
    address internal desk = makeAddr("desk");
    address internal other = makeAddr("other");
    address internal member = makeAddr("member");

    event BusinessApproved(address indexed sarraf, uint64 at);
    event BusinessApprovalWithdrawn(address indexed sarraf, uint64 from, string reason);
    event Decertified(address indexed sarraf);

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
        reg = v.sarrafRegistry;
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.prank(maintainer);
        reg.setBusinessApprover(approver);
        _dep(desk);
        _dep(other);
        vm.warp(block.timestamp + 7 days);
    }

    function _dep(address who) internal {
        usdt.mint(who, 10_000e6);
        vm.startPrank(who);
        usdt.approve(address(v.pool), 10_000e6);
        v.pool.deposit(10_000e6);
        vm.stopPrank();
    }

    function _approve(address who) internal {
        vm.prank(approver);
        reg.approveBusiness(who);
    }

    function _evaluate(address who) internal {
        vm.prank(who);
        reg.evaluate();
    }

    function _certify(address who) internal {
        _approve(who);
        _evaluate(who);
        assertTrue(reg.isCertified(who));
        vm.prank(who);
        reg.setAccepting(true);
    }

    function _withdraw(address who) internal {
        vm.prank(approver);
        reg.withdrawBusinessApproval(who, "the shop has closed");
    }

    // ------------------------------------------------------------- who

    function test_onlyTheApprover() public {
        address[3] memory no = [maintainer, desk, address(this)];
        for (uint256 i; i < 3; ++i) {
            vm.startPrank(no[i]);
            vm.expectRevert("SarrafRegistry: not approver");
            reg.approveBusiness(desk);
            vm.expectRevert("SarrafRegistry: not approver");
            reg.withdrawBusinessApproval(desk, "x");
            vm.stopPrank();
        }
    }

    /// The approver has no other power of the maintainer's.
    function test_approver_canDoNothingElse() public {
        vm.startPrank(approver);
        vm.expectRevert("SarrafRegistry: not maintainer");
        reg.suspend(desk, "x");
        vm.expectRevert("SarrafRegistry: not maintainer");
        reg.setFloor(1_000e6);
        vm.expectRevert("SarrafRegistry: not maintainer");
        reg.setBusinessApprover(approver);
        vm.expectRevert("MemberRegistry: not maintainer");
        v.memberRegistry.setNewSarrafGas(1 ether);
        vm.expectRevert();
        v.guard.pause();
        vm.stopPrank();
    }

    function test_setApprover_onlyTheMaintainer_neverItself() public {
        vm.expectRevert("SarrafRegistry: not maintainer");
        reg.setBusinessApprover(other);
        vm.expectRevert("SarrafRegistry: only deployer");
        reg.initBusinessApprover(other);
        vm.startPrank(maintainer);
        vm.expectRevert("SarrafRegistry: approver is the maintainer");
        reg.setBusinessApprover(maintainer);
        vm.expectRevert("SarrafRegistry: zero address");
        reg.setBusinessApprover(address(0));
        reg.setBusinessApprover(other);
        vm.stopPrank();
        vm.prank(approver);
        vm.expectRevert("SarrafRegistry: not approver");
        reg.approveBusiness(desk);
    }

    function test_noApprover_nobodyIsCertified() public {
        DeployV1.V1 memory w = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
        assertEq(w.sarrafRegistry.businessApprover(), address(0));
        vm.prank(address(0));
        vm.expectRevert("SarrafRegistry: zero address");
        w.sarrafRegistry.approveBusiness(address(0));
    }

    // --------------------------------------------------------- both needed

    function test_averageWithoutApproval_isRefused_andCostsNoEvaluation() public {
        vm.prank(desk);
        vm.expectRevert("SarrafRegistry: business not approved");
        reg.evaluate();
        assertEq(reg.lastEvaluatedAt(desk), 0);
        _certify(desk); // at once
    }

    function test_approvalWithoutAverage_doesNotCertify() public {
        address poor = makeAddr("poor");
        _approve(poor);
        assertTrue(reg.isBusinessApproved(poor));
        _evaluate(poor);
        assertFalse(reg.isCertified(poor));
    }

    function test_approval_hasItsDate_andDoesNotLapse() public {
        vm.expectEmit(address(reg));
        emit BusinessApproved(desk, uint64(block.timestamp));
        _approve(desk);
        _evaluate(desk);
        uint256 at = block.timestamp;
        assertEq(reg.businessApprovedAt(desk), at);
        vm.warp(at + 3 * 365 days);
        _evaluate(desk);
        assertTrue(reg.isCertified(desk));
        _approve(desk); // checked again
        assertEq(reg.businessApprovedAt(desk), block.timestamp);
        assertTrue(reg.isCertified(desk));
    }

    // --------------------------------------------------------- withdrawal

    function test_withdrawal_sevenDaysNotice_thenNotCertified_withoutAnyCall() public {
        _certify(desk);
        uint64 from = uint64(block.timestamp + 7 days);
        vm.expectEmit(address(reg));
        emit BusinessApprovalWithdrawn(desk, from, "the shop has closed");
        _withdraw(desk);
        vm.warp(from - 1);
        assertTrue(reg.isLive(desk));
        assertTrue(reg.isBusinessApproved(desk));
        assertFalse(reg.takesMoves(desk), "no gas is paid for a move that may come too late");
        vm.warp(from);
        assertFalse(reg.isCertified(desk));
        assertFalse(reg.isLive(desk));
        assertFalse(reg.isBusinessApproved(desk));
        assertFalse(v.pool.backingOf(desk) == 0);
        vm.expectEmit(address(reg));
        emit Decertified(desk);
        reg.sync(desk); // anyone may write it down
        assertFalse(reg.holdsCertificate(desk));
    }

    function test_withdrawal_needsAReason_andAnApproval() public {
        vm.startPrank(approver);
        vm.expectRevert("SarrafRegistry: not approved");
        reg.withdrawBusinessApproval(desk, "x");
        reg.approveBusiness(desk);
        vm.expectRevert("SarrafRegistry: no reason");
        reg.withdrawBusinessApproval(desk, "");
        reg.withdrawBusinessApproval(desk, "x");
        vm.expectRevert("SarrafRegistry: not approved");
        reg.withdrawBusinessApproval(desk, "x"); // cannot restart or extend the notice
        vm.stopPrank();
    }

    function test_withdrawal_canBeCancelledInItsNotice() public {
        _certify(desk);
        _withdraw(desk);
        vm.warp(block.timestamp + 6 days);
        _approve(desk);
        vm.warp(block.timestamp + 6 days);
        assertTrue(reg.isLive(desk));
        assertTrue(reg.takesMoves(desk));
    }

    /// Approving again after the end is a new approval: the sarraf evaluates
    /// again too.
    function test_approvalAfterTheEnd_isNewAndNeedsAnEvaluation() public {
        _certify(desk);
        _withdraw(desk);
        vm.warp(block.timestamp + 7 days);
        _approve(desk);
        assertFalse(reg.isCertified(desk));
        _evaluate(desk);
        assertTrue(reg.isCertified(desk));
    }

    function test_noCertificationDuringTheNotice() public {
        _approve(desk);
        _withdraw(desk);
        vm.prank(desk);
        vm.expectRevert("SarrafRegistry: business not approved");
        reg.evaluate();
    }

    /// Customers of a sarraf that lost its approval keep everything: they
    /// send, redeem, move away, and it may still sell to them.
    function test_lostApproval_membersSendRedeemMove() public {
        _certify(desk);
        _certify(other);
        uint256 id = uint256(uint160(desk));
        vm.startPrank(desk);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 1_000e6);
        vm.stopPrank();
        _withdraw(desk);
        vm.warp(block.timestamp + 7 days);
        assertEq(v.memberRegistry.sarrafOf(member), desk);

        vm.startPrank(member);
        v.iou.safeTransferFrom(member, makeAddr("friend"), id, 100e6, "");
        v.pool.redeem(desk, 300e6);
        vm.stopPrank();
        vm.startPrank(desk);
        v.pool.issue(member, 1e6);
        vm.expectRevert("MemberRegistry: consent needed");
        v.memberRegistry.addMember(makeAddr("new"));
        vm.stopPrank();
        vm.startPrank(member);
        vm.expectRevert("ReservePool: toSarraf not certified");
        v.pool.migrate(other, desk, 1e6);
        v.pool.migrate(desk, other, 601e6);
        vm.stopPrank();
        assertEq(v.iou.balanceOf(member, id), 0);
        assertEq(v.iou.balanceOf(member, uint256(uint160(other))), 601e6);
    }

    function test_lostApproval_noRecovery_noJudging_noToman() public {
        _certify(desk);
        vm.prank(desk);
        v.memberRegistry.addMember(member);
        vm.prank(member);
        v.recoveryModule.setRecoverer(desk);
        _withdraw(desk);
        vm.warp(block.timestamp + 7 days);
        vm.startPrank(desk);
        vm.expectRevert("Recovery: sarraf not certified");
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.expectRevert("Toman: not certified");
        v.tomanEscrow.setJudging(true);
        vm.expectRevert("Shop: sarraf not certified");
        v.shopEscrow.setShop(member, true);
        vm.stopPrank();
    }

    // ------------------------------------------------------------- voting

    /// The vote's count forgets the sarraf from the moment the approval ends.
    function test_standing_endsWithTheApproval() public {
        _certify(desk);
        _certify(other);
        uint256 since = block.timestamp;
        _withdraw(desk);
        vm.warp(since + 7 days - 1);
        assertEq(reg.standingCount(since), 2);
        vm.warp(since + 7 days);
        assertEq(reg.standingCount(since), 1);
        assertTrue(reg.wasStanding(desk, since + 7 days - 1, since));
        assertFalse(reg.wasStanding(desk, since + 7 days, since));
        vm.warp(since + 9 days);
        reg.sync(desk);
        assertEq(reg.standingCount(since), 1, "writing it down changes nothing");
        assertTrue(reg.wasStanding(desk, since + 7 days - 1, since));
        assertFalse(reg.wasStanding(desk, since + 8 days, since));
    }

    function test_standing_suspendedAndWithdrawn_countsOnce() public {
        _certify(desk);
        _certify(other);
        uint256 since = block.timestamp;
        _withdraw(desk);
        vm.prank(maintainer);
        reg.suspend(desk, "x");
        vm.warp(since + 7 days);
        assertEq(reg.standingCount(since), 1);
        vm.prank(maintainer);
        reg.unsuspend(desk);
        assertEq(reg.standingCount(since), 1, "the withdrawal still stands");
        reg.sync(desk);
        assertEq(reg.standingCount(since), 1);
    }

    /// A stolen approver key cannot make the vote's count too expensive: made-up
    /// sarrafs never enter its list.
    function test_attack_madeUpApprovals_doNotGrowTheCount() public {
        _certify(desk);
        uint256 since = block.timestamp;
        reg.standingCount(since);
        uint256 before = gasleft();
        reg.standingCount(since);
        before -= gasleft();
        vm.startPrank(approver);
        for (uint256 i = 1; i <= 200; ++i) {
            reg.approveBusiness(address(uint160(i)));
            reg.withdrawBusinessApproval(address(uint160(i)), "x");
        }
        vm.stopPrank();
        uint256 later = gasleft();
        reg.standingCount(since);
        later -= gasleft();
        assertLe(later, before + 1_000);
    }

    /// Nor can it touch money or hold anyone back at once: every withdrawal
    /// waits seven days, and the maintainer replaces the approver meanwhile.
    function test_attack_stolenApprover_isUndoneInItsNotice() public {
        _certify(desk);
        _withdraw(desk);
        vm.prank(maintainer);
        reg.setBusinessApprover(other);
        vm.prank(other);
        reg.approveBusiness(desk);
        vm.warp(block.timestamp + 30 days);
        assertTrue(reg.isLive(desk));
    }

    function test_neverCertified_cannotVote() public {
        vm.prank(maintainer);
        v.costs.enableVoting();
        vm.prank(maintainer);
        uint256 id = v.costs.fileClaim(1e6, bytes32(uint256(1)), "https://example.org/x", "servers");
        vm.prank(desk);
        vm.expectRevert();
        v.costs.voteNo(id);
    }
}
