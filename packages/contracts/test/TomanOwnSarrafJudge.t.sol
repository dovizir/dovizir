// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

/// The customer's own sarraf, then or now, is never a judge: also when it
/// takes the customer off its list around the moments the escrow looks.
contract TomanOwnSarrafJudgeTest is TomanBase {
    function setUp() public override {
        super.setUp();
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
    /// removing it again does not give the right to decide back.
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
        vm.expectRevert("Toman: judge not eligible");
        escrow.decide(id, 0, 0, 0);
    }
}
