// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Audit D-B: SarrafRegistry.evaluateFor — maintainer-only, decertify-only,
/// shares the sarraf's 24h cooldown; exit band floored at 90% of MIN_ENTRY_TWAB.
contract EvaluateForTest is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal a = makeAddr("sarrafA");
    address internal b = makeAddr("sarrafB");
    address internal member = makeAddr("member");
    address internal maintainer = makeAddr("maintainer");
    address internal stranger = makeAddr("stranger");
    address internal attacker = makeAddr("attacker");

    event EvaluatedFor(address indexed sarraf, address indexed caller, uint8 lowStreak);
    event Decertified(address indexed sarraf);

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
    }

    function _dep(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _eval(address who) internal {
        vm.prank(who);
        v.sarrafRegistry.evaluate();
    }

    function _evalFor(address target) internal {
        vm.prank(maintainer);
        v.sarrafRegistry.evaluateFor(target);
    }

    /// Issue-to-self + redeem cycles: the $100k cap bounds outstanding, not
    /// throughput, so a certified sarraf recovers ANY excess at 0.9% (#78).
    function _drain(address s, uint256 keep) internal {
        vm.startPrank(s);
        if (!v.memberRegistry.isMember(s)) v.memberRegistry.addMember(s);
        while (v.pool.backingOf(s) - v.pool.outstandingOf(s) > keep) {
            uint256 room = v.pool.backingOf(s) - v.pool.outstandingOf(s) - keep;
            uint256 capRoom = 100_000e6 - v.pool.outstandingOf(s); // default sarraf cap
            uint256 chunk = room > capRoom ? capRoom : room;
            v.pool.issue(s, chunk);
            v.pool.redeem(s, chunk);
        }
        vm.stopPrank();
    }

    // ------------------------------------------- the case for evaluateFor

    /// #78's scenario, exactly: the sole depositor certifies, cycles its whole
    /// backing out at 0.9%, and sits certified on ZERO backing. floor() is now
    /// 0, so without the exit minimum not even evaluateFor could drop it
    /// (0 < 90% of 0 is false). With max(floor, $1k) the exit band is $900.
    function test_DB_drainedSoleDepositor_floorZero_isDecertifiedByMaintainer() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _drain(a, 0);
        assertEq(v.pool.backingOf(a), 0, "drained");
        assertEq(v.sarrafRegistry.floor(), 0, "floor collapsed with it");
        assertTrue(v.sarrafRegistry.isCertified(a), "sticky without evaluateFor");
        assertEq(v.sarrafRegistry.exitThreshold(), 900e6, "exit band never below $900");

        vm.warp(block.timestamp + 7 days); // TWAB catches up with the drain
        _evalFor(a);
        vm.warp(block.timestamp + 1 days);
        _evalFor(a);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, false, false, false, address(v.sarrafRegistry));
        emit Decertified(a);
        _evalFor(a);
        assertFalse(v.sarrafRegistry.isCertified(a), "decertified by the maintainer");
    }

    /// The member-facing payoff: a drained sarraf with members is decertified
    /// by the maintainer, which unlocks the fee-free migrate (it requires the
    /// from-sarraf to be decertified) and rehomes the member.
    function test_DB_drainedSarrafWithMembers_membersMigrateFeeFree() public {
        _dep(a, 300_000e6);
        _dep(b, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _eval(b);
        vm.prank(a);
        v.memberRegistry.addMember(member);
        vm.prank(a);
        v.pool.issue(member, 2_000e6);
        _drain(a, 0); // only the member's 2k stays (fully backed)
        assertEq(v.pool.backingOf(a), 2_000e6);

        vm.prank(member);
        vm.expectRevert("ReservePool: fromSarraf still certified");
        v.pool.migrate(a, b, 2_000e6);

        vm.warp(block.timestamp + 7 days);
        for (uint256 i; i < 3; ++i) {
            _evalFor(a);
            vm.warp(block.timestamp + 1 days);
        }
        assertFalse(v.sarrafRegistry.isCertified(a));

        vm.prank(b);
        v.sarrafRegistry.setAccepting(true);
        vm.prank(member);
        v.pool.migrate(a, b, 2_000e6);
        assertEq(v.iou.balanceOf(member, uint256(uint160(b))), 2_000e6, "1:1, no fee");
        assertEq(v.memberRegistry.sarrafOf(member), b, "rehomed");
    }

    // ------------------------------------------------------- safety rails

    function test_evaluateFor_neverCertifies() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(maintainer);
        vm.expectRevert("SarrafRegistry: not certified");
        v.sarrafRegistry.evaluateFor(a);
        assertFalse(v.sarrafRegistry.isCertified(a));
        assertEq(v.sarrafRegistry.lastEvaluatedAt(a), 0, "did not burn a's cooldown");
    }

    function test_evaluateFor_sharesCooldown_bothWays() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        vm.prank(maintainer);
        vm.expectRevert("SarrafRegistry: cooldown");
        v.sarrafRegistry.evaluateFor(a);
        vm.warp(block.timestamp + 1 days);
        _evalFor(a);
        vm.prank(a);
        vm.expectRevert("SarrafRegistry: cooldown");
        v.sarrafRegistry.evaluate();
        // Nor does the maintainer get a fresh slot.
        vm.prank(maintainer);
        vm.expectRevert("SarrafRegistry: cooldown");
        v.sarrafRegistry.evaluateFor(a);
    }

    function test_evaluateFor_healthySarraf_isNoop_andEmits() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, true, false, true, address(v.sarrafRegistry));
        emit EvaluatedFor(a, maintainer, 0);
        _evalFor(a);
        assertTrue(v.sarrafRegistry.isCertified(a));
        assertEq(v.sarrafRegistry.lowStreak(a), 0);
    }

    function test_evaluateFor_cannotSpeedUpExit() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _drain(a, 0);
        vm.warp(block.timestamp + 7 days);
        _evalFor(a); // low 1
        vm.warp(block.timestamp + 1 days);
        _evalFor(a); // low 2
        // Hammering inside the cooldown does nothing.
        for (uint256 i; i < 5; ++i) {
            vm.prank(maintainer);
            vm.expectRevert("SarrafRegistry: cooldown");
            v.sarrafRegistry.evaluateFor(a);
        }
        assertTrue(v.sarrafRegistry.isCertified(a), "still needs a 3rd day");
        assertEq(v.sarrafRegistry.lowStreak(a), 2);
    }

    /// Nobody but the maintainer: not a stranger, a rival, the deployer or the
    /// sarraf itself (which has evaluate()). A refused call burns no cooldown.
    function test_evaluateFor_onlyMaintainer() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        vm.warp(block.timestamp + 1 days);
        uint64 last = v.sarrafRegistry.lastEvaluatedAt(a);
        address[4] memory callers = [stranger, attacker, address(this), a];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert("SarrafRegistry: not maintainer");
            v.sarrafRegistry.evaluateFor(a);
        }
        assertEq(v.sarrafRegistry.lastEvaluatedAt(a), last);
        _evalFor(a);
    }

    /// A recovered evaluation still resets the streak, whoever triggers it.
    function test_evaluateFor_recoveryResetsStreak() public {
        _dep(a, 100_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _dep(b, 1_000_000e6); // floor 220k: a is low
        vm.warp(block.timestamp + 1 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 1);
        _dep(a, 2_000_000e6); // a tops up; its TWAB recovers over the week
        vm.warp(block.timestamp + 7 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 0);
        assertTrue(v.sarrafRegistry.isCertified(a));
    }

    /// Exit minimum boundary: $900 TWAB stays, $899.999999 is low.
    function test_exitMinimum_boundary() public {
        _dep(a, 1_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        assertTrue(v.sarrafRegistry.isCertified(a));
        _drain(a, 900e6);
        vm.warp(block.timestamp + 7 days);
        assertEq(v.sarrafRegistry.twabOf(a), 900e6);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 0, "exactly $900 is not low");
        _drain(a, 900e6 - 1);
        vm.warp(block.timestamp + 7 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 1, "below $900 is low");
    }

    // ------------------------------------------------------------ griefing

    /// The griefing vector: inflate totalDeposits so 90% of the spot floor
    /// exceeds the victim's TWAB B, and hold it across 3 evaluations (>= 48h).
    /// Required attacker deposit: D > (5 / 0.9)·B − T0 = 5.556·B − T0.
    /// Victim B = $400k with T0 = $1M (victim at 2× the floor): D > $1,222,222.
    function test_griefing_cost_victimAtTwiceTheFloor() public {
        _dep(a, 400_000e6);
        _dep(b, 600_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        assertEq(v.sarrafRegistry.floor(), 200_000e6);

        // Just short: floor = 2,222,222/5 = 444,444.4 -> exit 399,999.96 < 400k.
        _dep(attacker, 1_222_222e6);
        vm.warp(block.timestamp + 1 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 0, "1,222,222 is not enough");

        // One more dollar tips it: exit 400,000.14 > 400k.
        _dep(attacker, 1e6);
        uint256 start = block.timestamp;
        for (uint256 i; i < 3; ++i) {
            vm.warp(block.timestamp + 1 days);
            _evalFor(a);
        }
        assertFalse(v.sarrafRegistry.isCertified(a), "griefed out");
        assertGe(block.timestamp - start, 48 hours, "capital held across >= 48h of evaluations");

        // Exit cost for the attacker on this base: deposits are one-way, so
        // it must certify itself (7-day TWAB >= floor) and cycle out at 0.9%.
        vm.warp(block.timestamp + 7 days);
        _eval(attacker);
        assertTrue(v.sarrafRegistry.isCertified(attacker));
        _drain(attacker, 0);
        uint256 lost = 1_222_223e6 - usdt.balanceOf(attacker);
        assertEq(lost, (1_222_223e6 * 90) / 10_000, "0.9% of the attack capital");
        // ≈ $11,000 burned + $1.22M tied up for >= 9 days, to suspend a $400k
        // desk that recertifies as soon as the floor falls back.
    }

    /// A victim whose TWAB is >= $900k (90% of FLOOR_CAP) cannot be griefed
    /// out at any attacker size: the floor is capped at $1M.
    function test_griefing_impossible_aboveCappedExit() public {
        _dep(a, 900_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _dep(attacker, 100_000_000e6); // $100M
        for (uint256 i; i < 4; ++i) {
            vm.warp(block.timestamp + 1 days);
            _evalFor(a);
        }
        assertTrue(v.sarrafRegistry.isCertified(a));
        assertEq(v.sarrafRegistry.lowStreak(a), 0);
    }

    /// Bound check on the formula across victims: the minimal sufficient
    /// attack is D* = ceil(5·B / 0.9) − T0 (+ rounding slack).
    function testFuzz_griefing_threshold(uint64 victimSeed, uint64 othersSeed) public {
        uint256 bv = bound(victimSeed, 1_000e6, 800_000e6);
        uint256 others = bound(othersSeed, 0, 10_000_000e6);
        _dep(a, bv);
        if (others > 0) _dep(b, others);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        if (!v.sarrafRegistry.isCertified(a)) return; // victim below the floor to begin with
        uint256 t0 = bv + others;
        // Smallest T with (T/5)·0.9 > B is T = ceil((B·50_000 + 1) / 9_000)·... ; use a
        // conservative +10 units above the real-number bound.
        uint256 tNeeded = (bv * 50_000) / 9_000 + 10;
        if (tNeeded <= t0) return; // already low: not a griefing case
        _dep(attacker, tNeeded - t0);
        vm.warp(block.timestamp + 1 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 1, "D* suffices");
    }
}
