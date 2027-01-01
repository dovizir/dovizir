// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// The fixed certification minimum: who may change it and when it applies, and
/// the live condition (a desk below the line loses its powers at once, while
/// nothing a member does is affected).
contract CertificationFloorTest is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal desk = makeAddr("desk");
    address internal desk2 = makeAddr("desk2");
    address internal member = makeAddr("member");
    address internal friend = makeAddr("friend");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0); // amounts here are exact
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _dep(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who, uint256 amount) internal {
        _dep(who, amount);
        vm.warp(_now() + 7 days);
        vm.prank(who);
        Business.evaluate(v.sarrafRegistry);
        assertTrue(v.sarrafRegistry.isCertified(who), "certify");
    }

    function _set(uint256 floor) internal {
        vm.prank(maintainer);
        v.sarrafRegistry.setFloor(floor);
    }

    function _floors(uint256 newcomers, uint256 certified) internal view {
        assertEq(v.sarrafRegistry.floor(), newcomers, "newcomers");
        assertEq(v.sarrafRegistry.certifiedFloor(), certified, "certified");
        assertEq(v.sarrafRegistry.exitThreshold(), certified * 9 / 10, "exit");
    }

    // ------------------------------------------------------------ the number

    function test_smallDeskCertifies_besideAVeryLargeOne() public {
        _certify(desk2, 50_000_000e6);
        _certify(desk, 5_000e6);
    }

    function test_setFloor_onlyMaintainer_andWithinBounds() public {
        address[3] memory callers = [desk, address(this), friend];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert("SarrafRegistry: not maintainer");
            v.sarrafRegistry.setFloor(6_000e6);
        }
        vm.startPrank(maintainer);
        vm.expectRevert("SarrafRegistry: floor out of range");
        v.sarrafRegistry.setFloor(1_000e6 - 1);
        vm.expectRevert("SarrafRegistry: floor out of range");
        v.sarrafRegistry.setFloor(50_000e6 + 1);
        vm.stopPrank();
        _set(1_000e6);
        _set(50_000e6);
    }

    function test_rise_newcomersAfter30Days_certifiedAfter60() public {
        uint256 t = _now();
        _set(20_000e6);
        _floors(5_000e6, 5_000e6);
        vm.warp(t + 30 days - 1);
        _floors(5_000e6, 5_000e6);
        vm.warp(t + 30 days);
        _floors(20_000e6, 5_000e6);
        vm.warp(t + 60 days - 1);
        _floors(20_000e6, 5_000e6);
        vm.warp(t + 60 days);
        _floors(20_000e6, 20_000e6);
    }

    function test_rise_cannotBeReplacedWhilePending_butCanBeDropped() public {
        uint256 t = _now();
        _set(20_000e6);
        vm.prank(maintainer);
        vm.expectRevert("SarrafRegistry: rise pending");
        v.sarrafRegistry.setFloor(30_000e6);
        vm.warp(t + 45 days); // newcomers already at 20k
        _set(5_000e6); // the current minimum: cancels
        _floors(5_000e6, 5_000e6);
        vm.warp(t + 90 days);
        _floors(5_000e6, 5_000e6);
    }

    function test_lowering_appliesAtOnce_andASecondRiseStartsFromTheFirst() public {
        uint256 t = _now();
        _set(20_000e6);
        vm.warp(t + 60 days);
        _set(30_000e6);
        _floors(20_000e6, 20_000e6);
        vm.warp(_now() + 60 days);
        _floors(30_000e6, 30_000e6);
        _set(2_000e6);
        _floors(2_000e6, 2_000e6);
    }

    function test_risenFloor_dropsASmallDesk_onlyAfterItsGrace() public {
        _certify(desk, 6_000e6);
        uint256 t = _now();
        _set(10_000e6);
        vm.warp(t + 59 days);
        vm.prank(maintainer);
        v.sarrafRegistry.evaluateFor(desk);
        assertEq(v.sarrafRegistry.lowStreak(desk), 0);
        assertTrue(v.sarrafRegistry.isLive(desk));
        vm.warp(t + 60 days);
        assertFalse(v.sarrafRegistry.isLive(desk), "below the new line");
        for (uint256 i; i < 3; ++i) {
            vm.prank(maintainer);
            v.sarrafRegistry.evaluateFor(desk);
            vm.warp(_now() + 1 days);
        }
        assertFalse(v.sarrafRegistry.isCertified(desk));
    }

    // ------------------------------------------------------- live condition

    /// Under the line a certified desk is as limited as a new one: it adds
    /// members only with their consent. Every unit is still backed, so it can
    /// go on handing out.
    function test_belowTheLine_membersOnlyWithConsent_untilRestored() public {
        _certify(desk, 8_000e6);
        vm.startPrank(desk);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 1_000e6);
        vm.warp(_now() + 1 days);
        v.pool.redeem(desk, 2_500e6); // 5,500 - exactly above the line
        v.pool.issue(member, 1e6);
        v.pool.redeem(desk, 1_000e6); // 4,500: exactly the line
        assertTrue(v.sarrafRegistry.isLive(desk));
        v.pool.redeem(desk, 1); // one unit under, certification untouched
        assertTrue(v.sarrafRegistry.isCertified(desk));
        assertFalse(v.sarrafRegistry.isLive(desk));

        vm.expectRevert("MemberRegistry: consent needed");
        v.memberRegistry.addMember(friend);
        v.pool.issue(member, 1e6);
        uint256 id = uint256(uint160(desk));
        v.iou.safeTransferFrom(desk, member, id, 1e6, "");
        vm.stopPrank();

        _dep(desk, 1); // restored: at once, no evaluation needed
        vm.startPrank(desk);
        v.memberRegistry.addMember(friend);
        v.pool.issue(member, 1e6);
        vm.stopPrank();
    }

    /// Nothing a member does depends on the desk's backing.
    function test_belowTheLine_membersSendRedeemLeaveAndMigrate() public {
        _certify(desk, 8_000e6);
        _certify(desk2, 8_000e6);
        vm.prank(desk2);
        v.sarrafRegistry.setAccepting(true);
        vm.startPrank(desk);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 3_000e6);
        vm.warp(_now() + 1 days);
        v.pool.redeem(desk, 5_000e6);
        vm.stopPrank();
        assertFalse(v.sarrafRegistry.isLive(desk));

        uint256 id = uint256(uint160(desk));
        vm.startPrank(member);
        v.iou.safeTransferFrom(member, friend, id, 500e6, "");
        v.pool.redeem(desk, 500e6);
        v.memberRegistry.leave(desk2);
        vm.stopPrank();

        // Once decertified, the rest moves to another desk.
        vm.warp(_now() + 7 days);
        for (uint256 i; i < 3; ++i) {
            vm.prank(maintainer);
            v.sarrafRegistry.evaluateFor(desk);
            vm.warp(_now() + 1 days);
        }
        vm.prank(member);
        v.pool.migrate(desk, desk2, 2_000e6);
        assertEq(v.iou.balanceOf(member, uint256(uint160(desk2))), 2_000e6);
    }

    /// Backing covers outstanding through any order of desk and member moves.
    function testFuzz_reserveAlwaysCoversHawala(uint96 d, uint96 out, uint96 back) public {
        uint256 amount = bound(d, 5_000e6, 1e15);
        _certify(desk, amount);
        vm.startPrank(desk);
        v.memberRegistry.addMember(member);
        uint256 given = bound(out, 1, amount);
        v.pool.issue(member, given);
        vm.stopPrank();
        uint256 r = bound(back, 1, given);
        vm.prank(member);
        v.pool.redeem(desk, r);
        assertEq(v.pool.backingOf(desk), amount - r);
        assertEq(usdt.balanceOf(address(v.pool)), v.pool.totalDeposits());
        assertEq(v.sarrafRegistry.isLive(desk), amount - r >= 4_500e6);
    }
}
