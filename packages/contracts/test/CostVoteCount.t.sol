// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CostClaimsTest} from "./CostClaims.t.sol";

/// The second way to reject a cost claim: more than half of the long-standing
/// sarrafs, one vote each. It is what money padded into "all backing" for a
/// week cannot reach.
contract CostVoteCountTest is CostClaimsTest {
    address internal whale = makeAddr("whale");

    /// Uncertified money that makes "a third of all backing" unreachable.
    function _pad() internal {
        _deposit(whale, 1_000_000e6);
        _wait(8 days);
    }

    function _standing() internal view returns (uint256) {
        return v.sarrafRegistry.standingCount(vm.getBlockTimestamp() - 90 days);
    }

    function _rejected(uint256 id) internal view returns (bool) {
        return costs.isRejected(id);
    }

    function _sarraf(string memory name, uint256 amount) internal returns (address s) {
        s = makeAddr(name);
        _deposit(s, amount);
        _wait(8 days);
        _evaluate(s);
    }

    function test_paddedBacking_isOutvotedOneEach() public {
        _wait(90 days);
        _pad();
        uint256 id = _file(500_000e6);
        assertEq(costs.claimAt(id).standing, 3);
        _no(a, id);
        assertFalse(_rejected(id), "1 of 3, and 1% of backing");
        _no(b, id);
        assertEq(costs.claimAt(id).noStanding, 2);
        assertTrue(_rejected(id), "2 of 3");
    }

    function test_exactlyHalfDoesNotReject() public {
        _sarraf("sarrafD", 10_000e6);
        _wait(90 days);
        _pad();
        uint256 id = _file(1e6);
        assertEq(costs.claimAt(id).standing, 4);
        _no(a, id);
        _no(b, id);
        assertFalse(_rejected(id), "2 of 4 is not more than half");
        _no(c, id);
        assertTrue(_rejected(id));
    }

    function test_offUntilNinetyDays() public {
        _wait(90 days - 8 days - 1);
        _pad();
        uint256 id = _file(1e6);
        assertEq(costs.claimAt(id).standing, 0);
        _no(a, id);
        _no(b, id);
        _no(c, id);
        assertFalse(_rejected(id), "only the backing route, and it is padded");
    }

    function test_offWithFewerThanThree() public {
        _wait(90 days);
        vm.prank(maintainer);
        v.sarrafRegistry.suspend(c, "x");
        _wait(7 days);
        _pad();
        uint256 id = _file(1e6);
        assertEq(costs.claimAt(id).standing, 2);
        _no(a, id);
        _no(b, id);
        assertFalse(_rejected(id));
    }

    function test_newSarrafsDoNotCount_howeverManyAreCertifiedBeforeFiling() public {
        _wait(90 days);
        for (uint256 i; i < 6; ++i) {
            _sarraf(string.concat("puppet", vm.toString(i)), 6_000e6);
        }
        assertEq(_standing(), 3);
        _pad();
        uint256 id = _file(1e6);
        _no(a, id);
        _no(b, id);
        assertTrue(_rejected(id));
    }

    /// Puppets set up months ahead on money then withdrawn stay "certified"
    /// (nobody evaluates them) but stop counting at once.
    function test_emptiedPuppetsDoNotCount() public {
        address[] memory p = new address[](6);
        for (uint256 i; i < 6; ++i) {
            p[i] = _sarraf(string.concat("ghost", vm.toString(i)), 6_000e6);
            _wait(24 hours);
            uint256 held = v.iou.balanceOf(p[i], uint160(p[i]));
            vm.prank(p[i]);
            v.pool.redeem(p[i], held);
            assertTrue(v.sarrafRegistry.isCertified(p[i]));
        }
        _wait(90 days);
        assertEq(_standing(), 3);
    }

    /// Takes `a` below the line (its backing is 9,990).
    function _dip() internal {
        uint256 held = v.iou.balanceOf(a, uint160(a));
        vm.prank(a);
        v.pool.redeem(a, held);
    }

    function test_aDipWithinSevenDaysKeepsTheStretch() public {
        _wait(90 days);
        _dip();
        _wait(7 days - 1);
        assertEq(_standing(), 3, "still standing while in grace");
        _deposit(a, 10_000e6);
        _wait(30 days);
        assertEq(_standing(), 3, "old start kept");
    }

    function test_aLongerDipRestartsTheNinetyDays() public {
        _wait(90 days);
        _dip();
        _wait(7 days);
        assertEq(_standing(), 2, "out of grace, with no transaction needed");
        _deposit(a, 10_000e6);
        assertEq(_standing(), 2, "standing again, but not for ninety days");
        assertEq(v.sarrafRegistry.standingCount(vm.getBlockTimestamp()), 3);
        _wait(90 days);
        assertEq(_standing(), 3);
    }

    /// In and out of grace: the allowance runs out, however short each backed spell.
    function test_cyclingInAndOutOfGraceDoesNotKeepAPlace() public {
        _wait(90 days);
        _wait(24 hours);
        _dip();
        _wait(6 days);
        _deposit(a, 10_000e6);
        assertEq(_standing(), 3);
        _wait(24 hours);
        _dip();
        _wait(6 days);
        _deposit(a, 10_000e6);
        assertEq(_standing(), 2, "12 days of dips in 2 weeks: restarted");
    }

    /// An ordinary sarraf that dips now and then keeps its place for years.
    function test_occasionalDipsArePaidOff() public {
        _wait(90 days);
        for (uint256 i; i < 6; ++i) {
            _wait(60 days); // pays off 5 days
            _dip();
            _wait(4 days);
            _deposit(a, 10_000e6);
            assertEq(_standing(), 3);
        }
    }

    /// A holder moves a working sarraf's hawala away for free just before a
    /// claim is filed: the sarraf still counts and can vote.
    function test_aHolderMovingAwayDoesNotSwitchTheCountOff() public {
        address member = makeAddr("member");
        vm.startPrank(a);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 5_600e6);
        vm.stopPrank();
        vm.prank(b);
        v.sarrafRegistry.setAccepting(true);
        _wait(90 days);
        _pad();
        vm.prank(member);
        v.pool.migrate(a, b, 5_600e6);
        _wait(1);
        uint256 id = _file(1e6);
        assertEq(costs.claimAt(id).standing, 3);
        _no(a, id);
        _no(b, id);
        _no(c, id);
        assertTrue(_rejected(id));
    }

    function test_leavingInTheFilingSecond_isCountedOnBothSides() public {
        _wait(90 days);
        _pad();
        vm.prank(a);
        v.pool.redeem(a, 9_000e6);
        uint256 id = _file(1e6);
        assertEq(costs.claimAt(id).standing, 3);
        _no(a, id);
        assertEq(costs.claimAt(id).noStanding, 1);
    }

    function test_anExpiredDipIsClosedBySync() public {
        _wait(90 days);
        _dip();
        _wait(8 days);
        v.sarrafRegistry.sync(a);
        assertEq(_standing(), 2);
        assertFalse(v.sarrafRegistry.wasStanding(a, vm.getBlockTimestamp(), vm.getBlockTimestamp() - 90 days));
    }

    /// The vote is judged as of the filing: nothing afterwards silences it.
    function test_whatHappensAfterFilingDoesNotSilence() public {
        _wait(90 days);
        _pad();
        uint256 id = _file(500_000e6);
        _wait(1 hours);
        uint256 held = v.iou.balanceOf(a, uint160(a));
        vm.prank(a);
        v.pool.redeem(a, held);
        vm.prank(b);
        v.pool.redeem(b, 19_000e6);
        vm.startPrank(maintainer);
        v.sarrafRegistry.suspend(a, "x");
        vm.stopPrank();
        _wait(7 days - 1 hours - 1);
        _no(a, id);
        _no(b, id);
        assertEq(costs.claimAt(id).noStanding, 2);
        assertTrue(_rejected(id));
    }

    /// Emptied in the very second of the filing, but after it: still a voter.
    function test_leavingInTheSameSecondAsFilingKeepsTheVote() public {
        _wait(90 days);
        _pad();
        uint256 id = _file(1e6);
        vm.prank(b);
        v.pool.redeem(b, 19_000e6);
        _no(b, id);
        assertEq(costs.claimAt(id).noStanding, 1);
    }

    function test_suspendedAtFiling_isNeitherCountedNorCounts() public {
        _sarraf("sarrafD", 10_000e6);
        _wait(90 days);
        vm.prank(maintainer);
        v.sarrafRegistry.suspend(c, "x");
        assertEq(_standing(), 4, "announced, not in force");
        _wait(7 days);
        assertEq(_standing(), 3);
        _pad();
        uint256 id = _file(1e6);
        _no(c, id);
        assertEq(costs.claimAt(id).noStanding, 0, "votes by backing only");
        vm.prank(maintainer);
        v.sarrafRegistry.unsuspend(c);
        assertEq(_standing(), 4);
    }

    function test_sync_dropsASarrafBelowARaisedMinimum() public {
        _wait(90 days);
        vm.prank(maintainer);
        v.sarrafRegistry.setFloor(20_000e6);
        _wait(60 days);
        assertEq(_standing(), 3, "nothing has moved yet");
        v.sarrafRegistry.sync(a);
        v.sarrafRegistry.sync(a);
        assertEq(_standing(), 3, "the raised line starts a dip");
        _wait(7 days);
        assertEq(_standing(), 2);
    }

    /// The tree against a straight count, over random backing changes.
    function testFuzz_standingCountMatchesAStraightCount(uint256 seed) public {
        address[] memory s = new address[](9);
        for (uint256 i; i < s.length; ++i) {
            s[i] = _sarraf(string.concat("f", vm.toString(i)), 6_000e6);
        }
        uint256[] memory since = new uint256[](s.length);
        for (uint256 i; i < s.length; ++i) {
            since[i] = vm.getBlockTimestamp();
        }
        // All stood from their own evaluation; read the truth from the registry.
        for (uint256 i; i < s.length; ++i) {
            assertTrue(v.sarrafRegistry.wasStanding(s[i], vm.getBlockTimestamp(), vm.getBlockTimestamp()));
        }
        for (uint256 step; step < 40; ++step) {
            seed = uint256(keccak256(abi.encode(seed)));
            address x = s[seed % s.length];
            _wait(1 days + (seed >> 16) % 10 days);
            if (step % 7 == 6) v.sarrafRegistry.sync(x);
            uint256 held = v.iou.balanceOf(x, uint160(x));
            if (held >= 5_000e6) {
                vm.prank(x);
                v.pool.redeem(x, held);
            } else {
                _deposit(x, 6_000e6);
            }
            _wait(1); // a stretch ending this very second still counts for wasStanding
            uint256 cutoff = vm.getBlockTimestamp() - (seed >> 32) % 60 days;
            uint256 n;
            address[3] memory base = [a, b, c];
            for (uint256 i; i < 3; ++i) {
                if (v.sarrafRegistry.wasStanding(base[i], vm.getBlockTimestamp(), cutoff)) ++n;
            }
            for (uint256 i; i < s.length; ++i) {
                if (v.sarrafRegistry.wasStanding(s[i], vm.getBlockTimestamp(), cutoff)) ++n;
            }
            assertEq(v.sarrafRegistry.standingCount(cutoff), n);
        }
    }
}
