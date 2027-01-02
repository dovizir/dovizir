// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// The customer's own sarraf, then or now, is never a judge: also when it
/// takes the customer off its list around the moments the escrow looks.
contract TomanOwnSarrafJudgeTest is TomanBase {
    function setUp() public override {
        super.setUp();
        registry.initRecovery(address(new RecoveryModule(registry, address(this), address(0))));
        vm.prank(sB);
        escrow.setJudging(true);
    }

    function _remove() internal {
        vm.prank(sB);
        registry.removeMember(cust);
    }

    /// The audit's case: removed just before the deal opens, back while the
    /// representative looks, removed again before the draw.
    function test_removedBeforeTheDealOpens_isNotDrawn() public {
        _remove();
        uint256 id = _shopSale(300e6);
        assertEq(escrow.dealOf(id).custSarraf, sB, "its last sarraf");
        _addMember(sB, cust);
        _sent(id, 0, rep1);
        _remove();
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        _drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, address(0));
        _is(id, 0, TomanEscrow.State.Undecided);
    }

    /// Removed, then passed through another sarraf, so that it is neither the
    /// last one nor the one the deal stores: still not drawn.
    function test_passedThroughAnotherSarraf_isNotDrawn() public {
        _remove();
        _addMember(j[0], cust);
        vm.prank(j[0]);
        registry.removeMember(cust);
        uint256 id = _shopSale(300e6);
        assertEq(escrow.dealOf(id).custSarraf, j[0]);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        _drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, address(0));
    }

    /// The same where a representative opens the deal (a purchase).
    function test_purchase_removedBefore_isNotDrawn() public {
        // custA belongs to sA; cust (of sB) buys sB hawala from sA's float.
        vm.prank(cust);
        iou.safeTransferFrom(cust, sA, tidB, 300e6, "");
        _fund(sA, tidB, 300e6, abi.encode(FLOAT, rep1, uint256(0), new TomanEscrow.Leg[](0)));
        _remove();
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidB, 300e6, cust, false);
        assertEq(escrow.dealOf(id).custSarraf, sB);
        _sent(id, 0, cust);
        vm.prank(rep1);
        escrow.dispute(id, 0, 1, 0);
        _drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, address(0));
    }

    /// A sarraf that had the customer only after the deal opened, and removed
    /// it before the draw: not drawn. Once drawn, adding the customer and
    /// removing it again changes nothing: it still decides.
    function test_sarrafAfterTheDealOpened_isNotAJudgeEither() public {
        _optIn(1);
        uint256 id = _shopSale(300e6);
        _sent(id, 0, rep1);
        _remove();
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        uint256 snap = vm.snapshotState();

        _addMember(j[0], cust);
        vm.prank(j[0]);
        registry.removeMember(cust);
        _drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, address(0), "had it before the draw");

        vm.revertToState(snap);
        _drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, j[0]);
        _addMember(j[0], cust);
        vm.prank(j[0]);
        registry.removeMember(cust);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(j[0]);
        escrow.decide(id, 0, 0, 0);
        _is(id, 0, TomanEscrow.State.Closed);
    }

    /// The customer leaves its sarraf for each honest judge in turn.
    function _tour(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            vm.prank(cust);
            registry.leave(j[i]);
            _addMember(j[i], cust);
        }
    }

    /// Joining and leaving honest sarrafs first uses up none of them but the
    /// last (its own sarraf now): chance still decides among the others.
    function test_customerCannotUseUpTheHonestJudges() public {
        vm.prank(sB);
        escrow.setJudging(false);
        _optIn(4);
        _tour(3);
        uint256[4] memory first;
        for (uint256 r; r < 60; ++r) {
            vm.roll(1000 + 7 * r);
            address j1 = escrow.partOf(_disputed(1e6), 0).judge1;
            for (uint256 i; i < 4; ++i) if (j1 == j[i]) ++first[i];
        }
        assertEq(first[2], 0, "its own sarraf now");
        assertGt(first[0], 8);
        assertGt(first[1], 8);
        assertGt(first[3], 8);
    }

    /// Joining the drawn judges one after the other takes the case from neither.
    function test_customerCannotBlockDrawnJudges() public {
        vm.prank(sB);
        escrow.setJudging(false);
        _optIn(4);
        uint256 id = _disputed(1_000e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.prank(cust);
        registry.leave(p.judge1);
        _addMember(p.judge1, cust);
        vm.warp(block.timestamp + 24 hours);
        uint256 snap = vm.snapshotState();
        vm.prank(p.judge1);
        escrow.decide(id, 0, 1_000e6, 0);
        vm.revertToState(snap);
        vm.prank(cust);
        registry.leave(p.judge2);
        _addMember(p.judge2, cust);
        vm.warp(block.timestamp + 3 days);
        vm.prank(p.judge2);
        escrow.decide(id, 0, 1_000e6, 0);
        _is(id, 0, TomanEscrow.State.Closed);
    }
}
