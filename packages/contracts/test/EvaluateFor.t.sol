// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Audit D-B: SarrafRegistry.evaluateFor — maintainer-only, decertify-only,
/// shares the sarraf's 24h cooldown; exit band at 90% of the fixed floor.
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
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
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

    /// A certified sarraf redeems its own held hawala (down to `keep`) at 0.9%.
    function _drain(address s, uint256 keep) internal {
        uint256 amount = v.iou.balanceOf(s, uint256(uint160(s))) - keep;
        vm.prank(s);
        v.pool.redeem(s, amount);
    }

    // ------------------------------------------- the case for evaluateFor

    /// #78's scenario: the sole depositor certifies, cycles its whole backing
    /// out at 0.9%, and stays certified on ZERO backing until evaluated.
    function test_DB_drainedSoleDepositor_isDecertifiedByMaintainer() public {
        _dep(a, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _drain(a, 0);
        assertEq(v.pool.backingOf(a), 0, "drained");
        assertEq(v.sarrafRegistry.floor(), 5_000e6, "floor is fixed");
        assertTrue(v.sarrafRegistry.isCertified(a), "sticky without evaluateFor");
        assertEq(v.sarrafRegistry.exitThreshold(), 4_500e6);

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
        _drain(a, 0); // only the member's 2k stays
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
        vm.warp(block.timestamp + 1 days);
        _drain(a, 1_000e6);
        vm.warp(block.timestamp + 7 days); // a is low
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 1);
        _dep(a, 10_000e6); // a tops up; its TWAB recovers over the week
        vm.warp(block.timestamp + 7 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 0);
        assertTrue(v.sarrafRegistry.isCertified(a));
    }

    /// Exit boundary: a $4,500 TWAB stays, one unit less is low.
    function test_exitMinimum_boundary() public {
        _dep(a, 5_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        assertTrue(v.sarrafRegistry.isCertified(a));
        _drain(a, 4_500e6);
        vm.warp(block.timestamp + 7 days);
        assertEq(v.sarrafRegistry.twabOf(a), 4_500e6);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 0, "exactly $4,500 is not low");
        _drain(a, 4_500e6 - 1);
        vm.warp(block.timestamp + 7 days);
        _evalFor(a);
        assertEq(v.sarrafRegistry.lowStreak(a), 1, "below $4,500 is low");
    }

    // ------------------------------------------------------------ griefing

    /// Under the old fraction-of-TVL floor a large enough deposit pushed an
    /// honest sarraf out. The floor is now fixed: nobody's deposit moves it.
    function testFuzz_griefing_impossible(uint64 victimSeed, uint96 attackSeed) public {
        uint256 bv = bound(victimSeed, 5_000e6, 800_000e6);
        _dep(a, bv);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _dep(attacker, bound(attackSeed, 1, 1e15));
        for (uint256 i; i < 3; ++i) {
            vm.warp(block.timestamp + 1 days);
            _evalFor(a);
        }
        assertTrue(v.sarrafRegistry.isCertified(a));
        assertEq(v.sarrafRegistry.lowStreak(a), 0);
    }
}
