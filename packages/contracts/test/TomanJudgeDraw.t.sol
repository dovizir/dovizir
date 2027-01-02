// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

/// Once the committed block's hash is public anyone can work out the draw. From
/// then on nothing a pool member, a party or a stranger does may choose the judge.
contract TomanJudgeDrawTest is TomanBase {
    function _toggle(address s) internal {
        vm.startPrank(s);
        escrow.setJudging(false);
        escrow.setJudging(true);
        vm.stopPrank();
    }

    /// A dispute whose committed hash can be read, not drawn yet.
    function _pending(uint256 r) internal returns (uint256 id) {
        vm.roll(block.number + 1 + 7 * r);
        id = _shopSale(4_000e6);
        vm.prank(rep1);
        escrow.markSent(id, 0, keccak256(abi.encode("receipt", r)), keccak256(abi.encode("code", r)));
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        vm.roll(escrow.partOf(id, 0).drawBlock + 1);
    }

    /// Who a draw now would give (the chain is put back).
    function _wouldBe(uint256 id) internal returns (address a, address b) {
        uint256 snap = vm.snapshotState();
        escrow.drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        (a, b) = (p.judge1, p.judge2);
        vm.revertToState(snap);
    }

    /// The audit's attack: a colluder and the deal's own sarraf re-enter the
    /// pool, up to six times, until the colluder has the first turn.
    function test_reentering_neverGivesAColluderTheTurn() public {
        address bad = j[1];
        vm.prank(sA);
        escrow.setJudging(true);
        _optIn(4);
        uint256 alone;
        for (uint256 r; r < 60; ++r) {
            uint256 snap = vm.snapshotState();
            uint256 id = _pending(r);
            (address first,) = _wouldBe(id);
            uint256 gained;
            if (first == bad) {
                ++alone;
            } else {
                for (uint256 k; k < 6; ++k) {
                    _toggle(k % 2 == 0 ? sA : bad);
                    (address now_,) = _wouldBe(id);
                    if (now_ != first) ++gained;
                }
            }
            vm.revertToState(snap);
            assertEq(gained, 0, "the order of the pool chose the judge");
        }
        assertGt(alone, 3, "the draw still picks everybody");
    }

    /// Leaving moves nobody else: the next one in rank takes the place.
    function testFuzz_leaving_onlyLosesOnesOwnTurn(uint256 r, uint256 who) public {
        _optIn(4);
        uint256 id = _pending(bound(r, 0, 1e6));
        (address a, address b) = _wouldBe(id);
        address leaver = j[bound(who, 0, 3)];
        vm.prank(leaver);
        escrow.setJudging(false);
        (address a2, address b2) = _wouldBe(id);
        if (leaver == a) assertEq(a2, b, "the second moves up");
        else assertEq(a2, a, "the first stays");
        if (leaver != a && leaver != b) assertEq(b2, b, "the second stays");
        // Back in, but too late for this draw.
        vm.prank(leaver);
        escrow.setJudging(true);
        (address a3, address b3) = _wouldBe(id);
        assertEq(a3, a2);
        assertEq(b3, b2);
    }

    /// In the pool by the block that commits: in the draw. From the committed
    /// block on: only in later draws.
    function test_joining_countsOnlyBeforeTheCommittedBlock() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        uint256 at = escrow.partOf(id, 0).drawBlock;
        vm.prank(j[0]);
        escrow.setJudging(true); // the same block as the dispute
        vm.roll(at);
        vm.prank(j[1]);
        escrow.setJudging(true);
        vm.roll(at + 1);
        vm.prank(j[2]);
        escrow.setJudging(true);
        escrow.drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.judge1, j[0]);
        assertEq(p.judge2, address(0), "the two late ones stay out");
        // A refusal commits a new block: now they are in.
        vm.prank(cust);
        escrow.refuseJudge(id, 0, j[0]);
        _drawJudges(id, 0);
        p = escrow.partOf(id, 0);
        assertTrue(p.judge1 != address(0) && p.judge2 != address(0));
    }

    /// Every sarraf opted out after the dispute: the part still finishes.
    function test_everybodyLeaves_partIsUndecided() public {
        _optIn(4);
        uint256 id = _pending(1);
        for (uint256 i; i < 4; ++i) {
            vm.prank(j[i]);
            escrow.setJudging(false);
        }
        escrow.drawJudges(id, 0);
        _is(id, 0, TomanEscrow.State.Undecided);
    }

    /// A lapsed draw takes those in the pool at the NEW commitment.
    function test_lapsedDraw_takesThePoolOfTheNewBlock() public {
        uint256 id = _pending(1); // nobody in the pool
        _optIn(2); // too late for this one
        vm.roll(block.number + 300);
        escrow.drawJudges(id, 0);
        _is(id, 0, TomanEscrow.State.Disputed);
        _drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertTrue(p.judge1 != address(0) && p.judge2 != address(0));
    }

    /// A sarraf that lost its certificate goes at once, also in a pending draw.
    function test_suspendedJudge_isOutOfAPendingDraw() public {
        _optIn(4);
        uint256 id = _pending(1);
        (address a, address b) = _wouldBe(id);
        vm.mockCall(address(sarrafRegistry), abi.encodeWithSignature("isSuspended(address)", a), abi.encode(true));
        (address a2,) = _wouldBe(id); // not pruned
        assertEq(a2, b);
        escrow.pruneJudge(a);
        (a2,) = _wouldBe(id);
        assertEq(a2, b);
    }

    /// A side that reads the coming second judge in the hash may not refuse
    /// the first and so throw the unseen draw away with it.
    function test_refusal_waitsForThePendingDraw() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        address first = escrow.partOf(id, 0).judge1;
        vm.prank(rep1);
        escrow.refuseJudge(id, 0, first);
        address left = escrow.partOf(id, 0).judge1;
        vm.roll(block.number + 2);
        vm.prank(cust);
        vm.expectRevert("Toman: draw first");
        escrow.refuseJudge(id, 0, left);
        escrow.drawJudges(id, 0);
        vm.prank(cust);
        escrow.refuseJudge(id, 0, left);
        assertEq(escrow.partOf(id, 0).refusedByConfirmer, left);
    }
}
