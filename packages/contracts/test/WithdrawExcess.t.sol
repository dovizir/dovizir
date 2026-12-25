// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Audit D-A: ReservePool.withdrawExcess — behaviour, fuzz and invariants on
/// the exact DeployV1 stack (guard wired, caps on).
contract WithdrawExcessTest is Test {
    DeployV1 internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal member = makeAddr("member");
    address internal whale = makeAddr("whale");

    event ExcessWithdrawn(address indexed sarraf, uint256 amount, uint256 fee);

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
    }

    function _deposit(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who, uint256 amount) internal {
        _deposit(who, amount);
        vm.warp(block.timestamp + 7 days);
        vm.prank(who);
        v.sarrafRegistry.evaluate();
        assertTrue(v.sarrafRegistry.isCertified(who), "certify");
    }

    // ---------------------------------------------------------------- basics

    function test_fee_roundsUp_neverZero() public view {
        assertEq(v.pool.withdrawFee(1), 1, "dust pays 1 unit");
        assertEq(v.pool.withdrawFee(111), 1);
        assertEq(v.pool.withdrawFee(10_000e6), 90e6, "exact 0.9%");
        assertEq(v.pool.withdrawFee(10_000e6 + 1), 90e6 + 1);
    }

    function test_cannotWithdrawOutstanding() public {
        _certify(sarraf, 10_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(sarraf);
        v.pool.issue(member, 2_000e6);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: exceeds excess");
        v.pool.withdrawExcess(8_000e6 + 1);
    }

    function test_zeroAmount_reverts() public {
        vm.expectRevert("ReservePool: zero amount");
        v.pool.withdrawExcess(0);
    }

    function test_depositLock_blocksFlashDeposit() public {
        _deposit(whale, 1_000_000e6);
        vm.prank(whale);
        vm.expectRevert("ReservePool: deposit locked");
        v.pool.withdrawExcess(1_000_000e6);
        assertEq(v.pool.withdrawableExcessOf(whale), 0);
        vm.warp(block.timestamp + 24 hours - 1);
        vm.prank(whale);
        vm.expectRevert("ReservePool: deposit locked");
        v.pool.withdrawExcess(1);
        vm.warp(block.timestamp + 1);
        vm.prank(whale);
        v.pool.withdrawExcess(1_000_000e6);
        assertEq(usdt.balanceOf(whale), 991_000e6);
    }

    function test_redepositRestartsLock() public {
        _deposit(whale, 1_000e6);
        vm.warp(block.timestamp + 2 days);
        _deposit(whale, 1);
        vm.prank(whale);
        vm.expectRevert("ReservePool: deposit locked");
        v.pool.withdrawExcess(1_000e6);
    }

    function test_emitsEvent_andUpdatesTwab() public {
        _deposit(whale, 70_000e6);
        vm.warp(block.timestamp + 7 days);
        assertEq(v.sarrafRegistry.twabOf(whale), 70_000e6);
        vm.expectEmit(true, false, false, true, address(v.pool));
        emit ExcessWithdrawn(whale, 70_000e6, 630e6);
        vm.prank(whale);
        v.pool.withdrawExcess(70_000e6);
        vm.warp(block.timestamp + 7 days);
        assertEq(v.sarrafRegistry.twabOf(whale), 0, "TWAB follows the withdrawal");
    }

    // ------------------------------------------------- certification interaction

    /// A certified sarraf can withdraw down to the floor computed AFTER the
    /// withdrawal (its own exit lowers totalDeposits), and not one unit more.
    function test_certified_withdrawDownToFloor_notBelow() public {
        _deposit(whale, 400_000e6);
        _certify(sarraf, 200_000e6); // T = 600k, floor = 120k
        uint256 max = v.pool.withdrawableExcessOf(sarraf);
        // keep = (400k - 1 unit) / 4 = 100k - 1 unit (integer floor() rounding
        // lets it sit one unit under 100k); after: T = 500k - 1, floor = keep.
        assertEq(max, 100_000e6 + 1);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: certified backing below floor");
        v.pool.withdrawExcess(max + 1);
        vm.prank(sarraf);
        v.pool.withdrawExcess(max);
        assertEq(v.pool.backingOf(sarraf), v.sarrafRegistry.floor(), "exactly at the floor");
        assertTrue(v.sarrafRegistry.isCertified(sarraf));
    }

    /// Withdrawing never moves a certified sarraf into the hysteresis band, so
    /// its later evaluations do not even start a low streak.
    function test_certified_withdraw_keepsEvaluationsGreen() public {
        _deposit(whale, 400_000e6);
        _certify(sarraf, 200_000e6);
        vm.startPrank(sarraf);
        v.pool.withdrawExcess(v.pool.withdrawableExcessOf(sarraf));
        vm.warp(block.timestamp + 7 days);
        v.sarrafRegistry.evaluate();
        vm.stopPrank();
        assertEq(v.sarrafRegistry.lowStreak(sarraf), 0);
        assertTrue(v.sarrafRegistry.isCertified(sarraf));
    }

    /// Someone else's deposit raised the floor above the sarraf's backing: no
    /// excess is withdrawable until it is back above the floor or decertified.
    function test_certified_belowFloor_cannotWithdraw() public {
        _certify(sarraf, 100_000e6);
        _deposit(whale, 1_000_000e6); // floor = 220k > 100k backing
        assertEq(v.pool.withdrawableExcessOf(sarraf), 0);
        vm.warp(block.timestamp + 1 days);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: certified backing below floor");
        v.pool.withdrawExcess(1);
    }

    /// Once decertified (3 low evaluations), the whole excess comes out, and
    /// the members' IOUs stay fully backed (withdrawExcess never touches the
    /// outstanding part), so they can still redeem or migrate.
    function test_decertified_withdrawsAllExcess_membersKeepBacking() public {
        _certify(sarraf, 100_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(sarraf);
        v.pool.issue(member, 2_000e6);
        _deposit(whale, 1_000_000e6);
        for (uint256 i; i < 3; ++i) {
            vm.warp(block.timestamp + 1 days);
            vm.prank(sarraf);
            v.sarrafRegistry.evaluate();
        }
        assertFalse(v.sarrafRegistry.isCertified(sarraf));
        assertEq(v.pool.withdrawableExcessOf(sarraf), 98_000e6);
        vm.prank(sarraf);
        v.pool.withdrawExcess(98_000e6);
        assertEq(v.pool.backingOf(sarraf), 2_000e6, "member's IOUs stay fully backed");
        assertEq(v.pool.outstandingOf(sarraf), 2_000e6);
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
        assertEq(usdt.balanceOf(member), 2_000e6 - 18e6);
    }

    /// The view the SPA uses is always accepted by the contract.
    function testFuzz_view_isAccepted(uint96 others, uint96 mine, uint96 issued) public {
        uint256 o = bound(others, 0, 20_000_000e6);
        uint256 m = bound(mine, 1e6, 5_000_000e6);
        if (o > 0) _deposit(whale, o);
        _deposit(sarraf, m);
        vm.warp(block.timestamp + 7 days);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        if (v.sarrafRegistry.isCertified(sarraf)) {
            vm.prank(sarraf);
            v.memberRegistry.addMember(member);
            uint256 i = bound(issued, 0, m < 2_000e6 ? m : 2_000e6); // wallet cap
            if (i > 0) {
                vm.prank(sarraf);
                v.pool.issue(member, i);
            }
        }
        uint256 w = v.pool.withdrawableExcessOf(sarraf);
        if (w > 0) {
            vm.prank(sarraf);
            v.pool.withdrawExcess(w);
            assertGe(v.pool.backingOf(sarraf), v.pool.outstandingOf(sarraf));
            if (v.sarrafRegistry.isCertified(sarraf)) {
                assertGe(v.pool.backingOf(sarraf), v.sarrafRegistry.floor());
                assertGe(v.pool.backingOf(sarraf), v.sarrafRegistry.MIN_ENTRY_TWAB());
            }
        }
    }

    /// Sole depositor (floor tracks its own backing): it may not withdraw
    /// below MIN_ENTRY_TWAB ($1k) and stay certified — the A1 entry rule.
    function test_certified_soleDepositor_keepsMinEntry() public {
        _certify(sarraf, 10_000e6);
        assertEq(v.pool.withdrawableExcessOf(sarraf), 9_000e6);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: certified backing below floor");
        v.pool.withdrawExcess(9_000e6 + 1);
        vm.prank(sarraf);
        v.pool.withdrawExcess(9_000e6);
        assertEq(v.pool.backingOf(sarraf), 1_000e6);
    }

    // -------------------------------------------------------------- pause

    function test_paused_blocksWithdraw_thenResumes() public {
        _deposit(whale, 10_000e6);
        vm.warp(block.timestamp + 1 days);
        vm.prank(maintainer);
        v.guard.pause();
        vm.prank(whale);
        vm.expectRevert("Guard: paused");
        v.pool.withdrawExcess(10_000e6);
        vm.warp(block.timestamp + 72 hours); // the pause is bounded
        vm.prank(whale);
        v.pool.withdrawExcess(10_000e6);
    }

    // ----------------------------------------------------------- fuzz: fee

    /// The fee is always charged, always ceil(0.9%), never less than a redeem
    /// of the same amount pays, and the fund books exactly what it receives.
    function testFuzz_fee_alwaysCharged(uint256 depositAmt, uint256 amount) public {
        depositAmt = bound(depositAmt, 1, 50_000_000e6);
        amount = bound(amount, 1, depositAmt);
        _deposit(whale, depositAmt);
        vm.warp(block.timestamp + 1 days);
        uint256 reservesBefore = v.fund.totalReserves();
        uint256 fundBalBefore = usdt.balanceOf(address(v.fund));
        vm.prank(whale);
        v.pool.withdrawExcess(amount);
        uint256 fee = v.fund.totalReserves() - reservesBefore;
        assertGt(fee, 0, "fee charged");
        assertEq(fee, (amount * 90 + 9_999) / 10_000, "ceil 0.9%");
        assertGe(fee, (amount * 90) / 10_000, "never cheaper than redeem");
        assertEq(usdt.balanceOf(address(v.fund)) - fundBalBefore, fee, "fund holds it");
        assertEq(usdt.balanceOf(whale), amount - fee, "net payout");
        assertEq(v.pool.backingOf(whale), depositAmt - amount);
    }

    function testFuzz_neverBelowOutstanding(uint256 backing, uint256 issued, uint256 amount) public {
        backing = bound(backing, 1_000e6, 100_000e6); // MIN_ENTRY_TWAB
        _certify(sarraf, backing);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        issued = bound(issued, 0, backing < 2_000e6 ? backing : 2_000e6); // wallet cap
        if (issued > 0) {
            vm.prank(sarraf);
            v.pool.issue(member, issued);
        }
        amount = bound(amount, 1, backing + 1);
        vm.prank(sarraf);
        try v.pool.withdrawExcess(amount) {
            assertLe(amount, backing - issued, "withdrew into outstanding");
        } catch {}
        assertGe(v.pool.backingOf(sarraf), v.pool.outstandingOf(sarraf));
    }
}

/// Bounded handler: deposits, issues, redeems, withdrawExcess, evaluations,
/// time and pauses across a few actors. Tracks every fee the pool books.
contract WithdrawExcessHandler is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address[] public actors;
    address public member;
    address public maintainer;

    uint256 public ghostWithdrawFees;
    uint256 public ghostWithdrawals;
    uint256 public ghostRedeemFees;
    bool public ghostCertifiedBelowFloorAfterWithdraw;
    bool public ghostBadPayout;

    constructor(DeployV1.V1 memory v_, MockUsdt usdt_, address maintainer_) {
        v = v_;
        usdt = usdt_;
        maintainer = maintainer_;
        actors.push(makeAddr("a0"));
        actors.push(makeAddr("a1"));
        actors.push(makeAddr("a2"));
        member = makeAddr("hmember");
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function _actor(uint256 s) internal view returns (address) {
        return actors[s % actors.length];
    }

    function deposit(uint256 s, uint256 amount) external {
        address a = _actor(s);
        amount = bound(amount, 1, 500_000e6);
        usdt.mint(a, amount);
        vm.startPrank(a);
        usdt.approve(address(v.pool), amount);
        try v.pool.deposit(amount) {} catch {}
        vm.stopPrank();
    }

    function issue(uint256 s, uint256 amount) external {
        address a = _actor(s);
        if (!v.sarrafRegistry.isCertified(a)) return;
        if (v.memberRegistry.sarrafOf(member) == address(0)) {
            vm.prank(a);
            try v.memberRegistry.addMember(member) {} catch {}
        }
        if (v.memberRegistry.sarrafOf(member) != a) return;
        uint256 room = v.pool.backingOf(a) - v.pool.outstandingOf(a);
        if (room == 0) return;
        amount = bound(amount, 1, room);
        vm.prank(a);
        try v.pool.issue(member, amount) {} catch {}
    }

    function redeem(uint256 s, uint256 amount) external {
        address a = _actor(s);
        uint256 bal = v.iou.balanceOf(member, uint256(uint160(a)));
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(member);
        try v.pool.redeem(a, amount) {
            ghostRedeemFees += (amount * 90) / 10_000;
        } catch {}
    }

    function withdraw(uint256 s, uint256 amount, bool exact) external {
        address a = _actor(s);
        uint256 maxW = v.pool.withdrawableExcessOf(a);
        // Sometimes the exact max, sometimes anything up to backing + 1.
        amount = exact && maxW > 0 ? maxW : bound(amount, 1, v.pool.backingOf(a) + 1);
        uint256 before = usdt.balanceOf(a);
        vm.prank(a);
        try v.pool.withdrawExcess(amount) {
            uint256 fee = (amount * 90 + 9_999) / 10_000;
            if (usdt.balanceOf(a) - before != amount - fee) ghostBadPayout = true;
            uint256 nb = v.pool.backingOf(a);
            if (v.sarrafRegistry.isCertified(a) && (nb < 1_000e6 || nb < v.sarrafRegistry.floor())) {
                ghostCertifiedBelowFloorAfterWithdraw = true;
            }
            ghostWithdrawFees += fee;
            ghostWithdrawals += 1;
        } catch {}
    }

    function evaluate(uint256 s) external {
        vm.prank(_actor(s));
        try v.sarrafRegistry.evaluate() {} catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1 hours, 3 days));
    }

    function pause() external {
        vm.prank(maintainer);
        try v.guard.pause() {} catch {}
    }
}

contract WithdrawExcessInvariantTest is StdInvariant, Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    WithdrawExcessHandler internal h;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        DeployV1 dep = new DeployV1();
        address maintainer = makeAddr("maintainer");
        v = dep.deploy(address(this), maintainer, address(usdt));
        h = new WithdrawExcessHandler(v, usdt, maintainer);
        targetContract(address(h));
    }

    /// backing >= outstanding for every actor, always.
    function invariant_backingCoversOutstanding() public view {
        for (uint256 i; i < h.actorCount(); ++i) {
            address a = h.actors(i);
            assertGe(v.pool.backingOf(a), v.pool.outstandingOf(a));
        }
    }

    /// The fund holds exactly every fee booked (redeem + withdraw), and every
    /// successful withdrawal paid a non-zero fee and the exact net amount.
    function invariant_feeAlwaysCharged() public view {
        assertEq(v.fund.totalReserves(), h.ghostRedeemFees() + h.ghostWithdrawFees());
        assertEq(usdt.balanceOf(address(v.fund)), v.fund.totalReserves());
        assertGe(h.ghostWithdrawFees(), h.ghostWithdrawals(), "each withdrawal paid >= 1 unit");
        assertFalse(h.ghostBadPayout(), "net payout");
    }

    /// Pool cash == totalDeposits == sum of tranche backing.
    function invariant_poolCashEqualsTotalDeposits() public view {
        uint256 sum;
        for (uint256 i; i < h.actorCount(); ++i) sum += v.pool.backingOf(h.actors(i));
        assertEq(v.pool.totalDeposits(), sum);
        assertEq(usdt.balanceOf(address(v.pool)), sum);
    }

    /// Non-vacuity: every run exercised at least one successful withdrawal.
    function afterInvariant() public view {
        assertGt(h.ghostWithdrawals(), 0, "no withdrawal ever succeeded");
    }

    /// A withdrawal never leaves a certified sarraf below the floor.
    function invariant_withdrawNeverThinsCertified() public view {
        assertFalse(h.ghostCertifiedBelowFloorAfterWithdraw());
    }
}
