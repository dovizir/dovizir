// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Regressions for the review of the shop escrow (PR #128).

import {PaymasterBase} from "./PaymasterBase.sol";
import {ShopBase} from "./ShopEscrow.t.sol";
import {ShopEscrow, IShopIou, IShopMembers, IShopSarrafs, ISuspendable} from "../src/ShopEscrow.sol";
import {
    DovizirPaymaster, UserOperation, IEntryPointV06, IMembership, ICertification, IRecoveryRequests
} from "../src/DovizirPaymaster.sol";

/// 1. The judge must not control whether the buyer can act at all.
contract ShopBuyerStepSponsorTest is PaymasterBase {
    ShopEscrow internal escrow;

    function setUp() public override {
        super.setUp();
        escrow = new ShopEscrow(
            IShopIou(address(iou)), IShopMembers(address(registry)), IShopSarrafs(address(sarrafRegistry)), maintainer
        );
        address[] memory t = new address[](3);
        t[0] = address(iou);
        t[1] = address(registry);
        t[2] = address(escrow);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config(
                IEntryPointV06(address(ep)), maintainer, factory, IMembership(address(registry)),
                ICertification(address(sarrafRegistry)), IRecoveryRequests(address(rec)), address(usdt),
                OPS, SARRAF_OPS, 0.01 ether, 400_000, 1_500_000, 1_000_000, 2 gwei, 0.01 gwei
            ),
            t
        );
        pm.initShopEscrow(address(escrow));
        pm.deposit{value: 1 ether}();
        pm.depositFor{value: 1 ether}(sarrafA);
        _addMember(sarrafA, memberA2); // the sarraf's own puppet shop
        vm.prank(sarrafA);
        escrow.setShop(memberA2, true);
        vm.prank(sarrafA);
        pool.issue(memberA1, 900e6);
    }

    /// Paid, and "delivered" though nothing was ever sent.
    function _falselyDelivered() internal returns (uint256 id) {
        vm.prank(memberA1);
        iou.safeTransferFrom(memberA1, address(escrow), _id(sarrafA), 100e6, abi.encode(memberA2, bytes32(0), uint8(7)));
        id = escrow.orderCount();
        vm.startPrank(memberA2);
        escrow.accept(id);
        escrow.ship(id, 0);
        escrow.delivered(id);
        vm.stopPrank();
    }

    function _call(bytes4 step, uint256 id) internal view returns (bytes memory) {
        return _exec(address(escrow), 0, abi.encodeWithSelector(step, id, bytes32(0)));
    }

    function _remove() internal {
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
    }

    function test_removedBuyerCanStillReport_paidByTheJudge() public {
        uint256 id = _falselyDelivered();
        _remove();
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(memberA1, _call(escrow.reportProblem.selector, id)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "the judge pays");
        _assertSolvent(_desks(sarrafA));
    }

    function test_emptiedTank_buyerCanStillDisputeAndAppeal_maintainerPays() public {
        uint256 id = _falselyDelivered();
        vm.prank(memberA1);
        escrow.reportProblem(id, 0);
        vm.prank(memberA2);
        escrow.answer(id, 0, 0);
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 fund = pm.maintainerFund();
        uint256 cost = _run(_op(memberA1, _call(escrow.dispute.selector, id)));
        assertLe(pm.maintainerFund(), fund - cost, "the maintainer pays");
        vm.prank(memberA1);
        escrow.dispute(id, 0);
        vm.prank(sarrafA);
        escrow.decide(id, 0, 0);
        _run(_op(memberA1, _call(escrow.appeal.selector, id)));
        _assertSolvent(_desks(sarrafA));
    }

    function test_usedUpQuota_doesNotPushAReportPastItsDeadline() public {
        uint256 id = _falselyDelivered();
        for (uint256 i; i < OPS; ++i) {
            _run(_op(memberA1, _exec(address(iou), 0, abi.encodeCall(iou.setApprovalForAll, (handles, true)))));
        }
        (, uint256 validAfter) = _validate(_op(memberA1, _call(escrow.reportProblem.selector, id)));
        assertEq(validAfter, 0, "not deferred to tomorrow");
    }

    function test_onlyTheBuyersDueStep_isSponsored() public {
        uint256 id = _falselyDelivered();
        _remove();
        // Wrong step for the state, another account, another call, a batch.
        _refused(_op(memberA1, _call(escrow.appeal.selector, id)), "Paymaster: not a member");
        vm.prank(sarrafA);
        registry.removeMember(memberA2);
        _refused(_op(memberA2, _call(escrow.reportProblem.selector, id)), "Paymaster: not a member");
        _refused(
            _op(memberA1, _exec(address(escrow), 0, abi.encodeCall(escrow.confirm, (id)))), "Paymaster: not a member"
        );
        DovizirPaymaster.Call[] memory two = new DovizirPaymaster.Call[](2);
        bytes memory data = abi.encodeCall(escrow.reportProblem, (id, bytes32(0)));
        two[0] = DovizirPaymaster.Call(address(escrow), 0, data);
        two[1] = DovizirPaymaster.Call(address(escrow), 0, data);
        _refused(_op(memberA1, _batch(two)), "Paymaster: not a member");
        // Past the window there is nothing left to protect.
        vm.warp(block.timestamp + 7 days);
        _refused(_op(memberA1, _call(escrow.reportProblem.selector, id)), "Paymaster: not a member");
    }

    function test_budgetCannotBeDrained() public {
        uint256 id = _falselyDelivered();
        _remove();
        bytes memory report = _call(escrow.reportProblem.selector, id);
        _run(_op(memberA1, report));
        _run(_op(memberA1, report));
        _refused(_op(memberA1, report), "Paymaster: buyer step budget");

        // Per judging sarraf per day: nine more orders, two tries each.
        vm.prank(sarrafA);
        pool.issue(memberA2, 1);
        for (uint256 i; i < 9; ++i) {
            vm.prank(sarrafA);
            registry.addMember(recipient1);
            vm.prank(sarrafA);
            pool.issue(recipient1, 1e6);
            vm.prank(recipient1);
            iou.safeTransferFrom(recipient1, address(escrow), _id(sarrafA), 1e6, abi.encode(memberA2, bytes32(0), uint8(7)));
            uint256 oid = escrow.orderCount();
            vm.startPrank(memberA2);
            escrow.accept(oid);
            escrow.ship(oid, 0);
            vm.stopPrank();
            vm.prank(sarrafA);
            registry.removeMember(recipient1);
            _run(_op(recipient1, _call(escrow.reportProblem.selector, oid)));
            _run(_op(recipient1, _call(escrow.reportProblem.selector, oid)));
            vm.warp(block.timestamp + 1); // same day
        }
        uint256 last = _falselyDeliveredFor(recipient2);
        _refused(_op(recipient2, _call(escrow.reportProblem.selector, last)), "Paymaster: buyer step budget");
    }

    function _falselyDeliveredFor(address who) internal returns (uint256 id) {
        vm.prank(sarrafA);
        registry.addMember(who);
        vm.prank(sarrafA);
        pool.issue(who, 1e6);
        vm.prank(who);
        iou.safeTransferFrom(who, address(escrow), _id(sarrafA), 1e6, abi.encode(memberA2, bytes32(0), uint8(7)));
        id = escrow.orderCount();
        vm.startPrank(memberA2);
        escrow.accept(id);
        escrow.ship(id, 0);
        vm.stopPrank();
        vm.prank(sarrafA);
        registry.removeMember(who);
    }
}

/// 2 and 3: a sarraf that lost its certification, and claims in parts.
contract ShopReviewEscrowTest is ShopBase {
    function test_decertifiedSarraf_shopCloses_andItCannotJudge() public {
        uint256 id = _disputed(100e6);
        _decertify(sarrafA);
        assertFalse(escrow.isOpen(shop));
        vm.prank(buyer);
        vm.expectRevert("Shop: not a shop");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, _data(shop, 7));
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 0, 0);
        vm.prank(maintainer);
        escrow.decide(id, 100e6, 0);
        assertEq(uint256(_status(id)), uint256(ShopEscrow.Status.Closed));
    }

    function test_suspendedSarraf_shopTakesNoPayments() public {
        vm.mockCall(
            address(sarrafRegistry), abi.encodeCall(ISuspendable.isSuspended, (sarrafA)), abi.encode(true)
        );
        assertFalse(escrow.isOpen(shop));
        vm.prank(buyer);
        vm.expectRevert("Shop: not a shop");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, _data(shop, 7));
    }

    function test_owedAboveAWalletCap_isClaimedInParts() public {
        gate.set(buyer, true);
        vm.prank(maintainer);
        guard.setDefaultWalletCap(1_000e6);
        uint256 a = _pay(900e6);
        vm.prank(sarrafA);
        pool.issue(buyer, 900e6);
        uint256 b = _pay(900e6);
        vm.prank(sarrafA);
        pool.issue(buyer, 900e6);
        vm.startPrank(buyer);
        escrow.cancel(a);
        escrow.cancel(b);
        assertEq(escrow.owed(buyer, tid), 1_800e6);
        iou.safeTransferFrom(buyer, outsider, tid, _bal(buyer), "");
        vm.expectRevert("Guard: wallet cap");
        escrow.claim(tid, 1_800e6);
        vm.expectRevert("Shop: nothing to claim");
        escrow.claim(tid, 1_801e6);
        escrow.claim(tid, 1_000e6);
        assertEq(escrow.owed(buyer, tid), 800e6);
        iou.safeTransferFrom(buyer, recipient2, tid, _bal(buyer) - 500e6, "");
        iou.safeTransferFrom(buyer, recipient1, tid, _bal(buyer), "");
        escrow.claim(tid, 800e6);
        assertEq(_bal(address(escrow)), 0);
    }
}
