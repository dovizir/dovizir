// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {ShopEscrow, IShopIou, IShopMembers, IShopSarrafs} from "../src/ShopEscrow.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";
import {IouToken} from "../src/IouToken.sol";

contract WordsGate {
    mapping(address => bool) public hasRecoveryWords;

    function set(address a, bool on) external {
        hasRecoveryWords[a] = on;
    }
}

abstract contract ShopBase is ArmBase {
    ShopEscrow internal escrow;
    WordsGate internal gate;
    ProtocolGuard internal guard;
    address internal maintainer = makeAddr("maintainer");
    address internal buyer;
    address internal shop;
    uint256 internal tid;
    bytes32 internal constant DETAILS = keccak256("details");

    function setUp() public virtual override {
        super.setUp();
        gate = new WordsGate();
        guard = new ProtocolGuard(maintainer, sarrafRegistry, type(uint256).max, type(uint256).max);
        escrow = new ShopEscrow(
            IShopIou(address(iou)),
            IShopMembers(address(registry)),
            IShopSarrafs(address(sarrafRegistry)),
            maintainer
        );
        address[] memory exempt = new address[](3);
        exempt[0] = address(escrow);
        exempt[1] = sarrafA; // fixture sarrafs are plain keys: float only
        exempt[2] = sarrafB;
        iou.initHoldingGate(address(gate), exempt);
        iou.initGuard(address(guard));

        buyer = memberA1;
        shop = memberA2;
        _certify(sarrafA);
        _addMember(sarrafA, buyer);
        _addMember(sarrafA, shop);
        _checkShop(sarrafA, shop);
        tid = _id(sarrafA);
        vm.prank(sarrafA);
        pool.issue(buyer, 900e6);
        vm.prank(sarrafA);
        escrow.setShop(shop, true);
    }

    function _data(address to, uint8 days_) internal pure returns (bytes memory) {
        return abi.encode(to, DETAILS, days_);
    }

    function _pay(uint256 amount) internal returns (uint256) {
        vm.prank(buyer);
        iou.safeTransferFrom(buyer, address(escrow), tid, amount, _data(shop, 7));
        return escrow.orderCount();
    }

    function _accepted(uint256 amount) internal returns (uint256 id) {
        id = _pay(amount);
        vm.prank(shop);
        escrow.accept(id);
    }

    function _shipped(uint256 amount) internal returns (uint256 id) {
        id = _accepted(amount);
        vm.prank(shop);
        escrow.ship(id, keccak256("track"));
    }

    function _delivered(uint256 amount) internal returns (uint256 id) {
        id = _shipped(amount);
        vm.prank(shop);
        escrow.delivered(id);
    }

    function _disputed(uint256 amount) internal returns (uint256 id) {
        id = _delivered(amount);
        vm.prank(buyer);
        escrow.reportProblem(id, keccak256("broken"));
        vm.prank(shop);
        escrow.answer(id, 0, keccak256("no"));
        vm.prank(buyer);
        escrow.dispute(id, keccak256("yes it is"));
    }

    function _bal(address a) internal view returns (uint256) {
        return iou.balanceOf(a, tid);
    }

    function _status(uint256 id) internal view returns (ShopEscrow.Status) {
        return escrow.orderOf(id).status;
    }

    function _closed(uint256 id, uint256 buyerBal, uint256 shopBal) internal view {
        assertEq(uint256(_status(id)), uint256(ShopEscrow.Status.Closed), "closed");
        assertEq(_bal(buyer), buyerBal, "buyer");
        assertEq(_bal(shop), shopBal, "shop");
        assertEq(_bal(address(escrow)), 0, "escrow empty");
        assertEq(escrow.pendingOf(shop), 0, "pending");
    }

    function _settleAt(uint256 id) internal {
        vm.warp(escrow.dueAt(id) - 1);
        vm.expectRevert("Shop: not due");
        escrow.settle(id);
        vm.warp(block.timestamp + 1);
        vm.prank(outsider);
        escrow.settle(id);
    }
}

contract ShopEscrowTest is ShopBase {
    // ------------------------------------------------------------ happy paths

    function test_payAcceptShipDeliver_releasedAfter7Days() public {
        uint256 id = _delivered(100e6);
        assertEq(escrow.dueAt(id), block.timestamp + 7 days);
        _settleAt(id);
        _closed(id, 800e6, 100e6);
    }

    function test_buyerConfirmsEarly() public {
        uint256 id = _shipped(100e6);
        vm.prank(buyer);
        escrow.confirm(id);
        _closed(id, 800e6, 100e6);
    }

    // --------------------------------------------------------------- timeouts

    function test_cancelBeforeAcceptance_only() public {
        uint256 id = _pay(100e6);
        vm.prank(shop);
        vm.expectRevert("Shop: not the buyer");
        escrow.cancel(id);
        vm.prank(buyer);
        escrow.cancel(id);
        _closed(id, 900e6, 0);
        uint256 id2 = _accepted(100e6);
        vm.prank(buyer);
        vm.expectRevert("Shop: wrong status");
        escrow.cancel(id2);
    }

    function test_notAcceptedIn24h_refunded() public {
        uint256 id = _pay(100e6);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(shop);
        vm.expectRevert("Shop: too late");
        escrow.accept(id);
        escrow.settle(id);
        _closed(id, 900e6, 0);
    }

    function test_notShippedInStatedDays_refunded() public {
        vm.prank(shop);
        escrow.setShipDays(2);
        vm.prank(buyer);
        iou.safeTransferFrom(buyer, address(escrow), tid, 100e6, _data(shop, 2));
        uint256 id = 1;
        vm.startPrank(shop);
        escrow.accept(id);
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert("Shop: too late");
        escrow.ship(id, 0);
        vm.stopPrank();
        escrow.settle(id);
        _closed(id, 900e6, 0);
    }

    function test_deliveryNeverRecorded_goesToSarrafAfter30Days_notToShop() public {
        uint256 id = _shipped(100e6);
        _settleAt(id);
        assertEq(uint256(_status(id)), uint256(ShopEscrow.Status.Disputed));
        vm.prank(shop);
        vm.expectRevert("Shop: wrong status");
        escrow.delivered(id);
        vm.prank(sarrafA);
        escrow.decide(id, 100e6, 0);
        _settleAt(id); // appeal window
        _closed(id, 900e6, 0);
    }

    function test_cannotRecordDeliveryAfterDeadline() public {
        uint256 id = _shipped(100e6);
        vm.warp(block.timestamp + 30 days);
        vm.prank(shop);
        vm.expectRevert("Shop: too late");
        escrow.delivered(id);
    }

    function test_noReportAfterReleaseWindow() public {
        uint256 id = _delivered(100e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(buyer);
        vm.expectRevert("Shop: cannot report now");
        escrow.reportProblem(id, 0);
    }

    // --------------------------------------------------------------- problems

    function test_shopRefundsInFull() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.reportProblem(id, 0);
        vm.prank(shop);
        escrow.refund(id);
        _closed(id, 900e6, 0);
    }

    function test_partialOffer_accepted() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.reportProblem(id, 0);
        vm.startPrank(shop);
        vm.expectRevert("Shop: use refund");
        escrow.answer(id, 100e6, 0);
        escrow.answer(id, 30e6, 0);
        vm.stopPrank();
        vm.prank(buyer);
        escrow.acceptAnswer(id);
        _closed(id, 830e6, 70e6);
    }

    function test_answerStands_whenBuyerSilent() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.reportProblem(id, 0);
        vm.prank(shop);
        escrow.answer(id, 30e6, 0);
        _settleAt(id);
        _closed(id, 830e6, 70e6);
    }

    function test_shopSilent_goesToSarraf_byBuyerOrAnyone() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.reportProblem(id, 0);
        vm.prank(buyer);
        vm.expectRevert("Shop: cannot dispute now");
        escrow.dispute(id, 0);
        vm.warp(block.timestamp + 3 days);
        vm.prank(shop);
        vm.expectRevert("Shop: too late");
        escrow.answer(id, 0, 0);
        vm.prank(buyer);
        escrow.dispute(id, 0);
        assertEq(uint256(_status(id)), uint256(ShopEscrow.Status.Disputed));

        uint256 id2 = _delivered(100e6);
        vm.prank(buyer);
        escrow.reportProblem(id2, 0);
        _settleAt(id2);
        assertEq(uint256(_status(id2)), uint256(ShopEscrow.Status.Disputed));
    }

    function test_sarrafDecides_thenStands() public {
        uint256 id = _disputed(100e6);
        vm.prank(maintainer);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 100e6, 0);
        vm.prank(sarrafB);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 100e6, 0);
        vm.prank(sarrafA);
        vm.expectRevert("Shop: more than paid");
        escrow.decide(id, 101e6, 0);
        vm.prank(sarrafA);
        escrow.decide(id, 40e6, 0);
        _settleAt(id);
        _closed(id, 840e6, 60e6);
    }

    function test_appeal_maintainerIsFinal() public {
        uint256 id = _disputed(100e6);
        vm.prank(sarrafA);
        escrow.decide(id, 0, 0);
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not a party");
        escrow.appeal(id, 0);
        vm.prank(buyer);
        escrow.appeal(id, 0);
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not the maintainer");
        escrow.decide(id, 0, 0);
        vm.prank(maintainer);
        escrow.decide(id, 100e6, 0);
        _closed(id, 900e6, 0);
        vm.prank(maintainer);
        vm.expectRevert("Shop: wrong status");
        escrow.decide(id, 0, 0);
    }

    function test_appealUnheard_sarrafRulingStands() public {
        uint256 id = _disputed(100e6);
        vm.prank(sarrafA);
        escrow.decide(id, 25e6, 0);
        vm.prank(shop);
        escrow.appeal(id, 0);
        _settleAt(id);
        _closed(id, 825e6, 75e6);
    }

    function test_noAppealAfterWindow() public {
        uint256 id = _disputed(100e6);
        vm.prank(sarrafA);
        escrow.decide(id, 0, 0);
        vm.warp(block.timestamp + 3 days);
        vm.prank(buyer);
        vm.expectRevert("Shop: too late");
        escrow.appeal(id, 0);
    }

    function test_sarrafSilent_maintainerDecides() public {
        uint256 id = _disputed(100e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 0, 0);
        vm.prank(maintainer);
        escrow.decide(id, 50e6, 0);
        _closed(id, 850e6, 50e6);
    }

    function test_nobodyEverRules_buyerRefunded() public {
        uint256 id = _disputed(100e6);
        _settleAt(id);
        _closed(id, 900e6, 0);
    }

    function test_suspendedSarraf_cannotJudge_maintainerDoesAtOnce() public {
        uint256 id = _disputed(100e6);
        vm.mockCall(
            address(sarrafRegistry), abi.encodeCall(IShopSarrafs.isSuspended, (sarrafA)), abi.encode(true)
        );
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 0, 0);
        vm.prank(sarrafA);
        vm.expectRevert("Shop: sarraf not certified");
        escrow.setShop(shop, true);
        vm.prank(maintainer);
        escrow.decide(id, 100e6, 0);
        _closed(id, 900e6, 0);
    }

    function test_sarrafWhoIsTheBuyer_cannotJudge() public {
        // sarrafB holds sarrafA's paper and buys from A's shop, then B's shop.
        vm.prank(buyer);
        iou.safeTransferFrom(buyer, sarrafB, tid, 200e6, "");
        _certify(sarrafB);
        _addMember(sarrafB, recipient1);
        _checkShop(sarrafB, recipient1);
        vm.prank(sarrafB);
        escrow.setShop(recipient1, true);
        vm.prank(sarrafB);
        iou.safeTransferFrom(sarrafB, address(escrow), tid, 100e6, _data(recipient1, 7));
        vm.startPrank(recipient1);
        escrow.accept(1);
        escrow.ship(1, 0);
        vm.stopPrank();
        vm.prank(sarrafB);
        escrow.reportProblem(1, 0);
        escrow.orderOf(1);
        vm.warp(block.timestamp + 3 days);
        vm.prank(sarrafB);
        escrow.dispute(1, 0);
        vm.prank(sarrafB);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(1, 100e6, 0);
        vm.prank(maintainer);
        escrow.decide(1, 100e6, 0);
        assertEq(_bal(sarrafB), 200e6);
    }

    function test_arbiterIsTheShopsSarrafAtPayment() public {
        _certify(sarrafB);
        uint256 id = _disputed(100e6);
        vm.prank(sarrafA);
        registry.removeMember(shop);
        vm.prank(sarrafB);
        registry.addMember(shop);
        assertFalse(escrow.isOpen(shop), "old registration lapses");
        vm.prank(sarrafB);
        vm.expectRevert("Shop: not the judge");
        escrow.decide(id, 0, 0);
        vm.prank(sarrafA);
        escrow.decide(id, 0, 0);
    }

    // --------------------------------------------------------------- registry

    function test_onlyASarrafsOwnMemberCanBeAShop() public {
        vm.prank(sarrafA);
        vm.expectRevert("Shop: not your member");
        escrow.setShop(outsider, true);
        vm.prank(outsider);
        vm.expectRevert("Shop: sarraf not certified");
        escrow.setShop(shop, true);
        vm.prank(outsider);
        vm.expectRevert("Shop: not allowed");
        escrow.setShop(shop, false);
        vm.prank(shop);
        escrow.setShop(shop, false);
        vm.prank(buyer);
        vm.expectRevert("Shop: not a shop");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, _data(shop, 7));
    }

    /// A shop's business is checked first; lowering the level closes it to new
    /// orders and leaves the open ones alone.
    function test_shopNeedsLevelTwo() public {
        vm.prank(sarrafA);
        vm.expectRevert("Shop: business not checked");
        escrow.setShop(buyer, true);

        uint256 id = _shipped(100e6);
        vm.prank(sarrafA);
        kycRegistry.attest(shop, 1);
        assertFalse(escrow.isOpen(shop));
        vm.prank(buyer);
        vm.expectRevert("Shop: not a shop");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, _data(shop, 7));
        vm.prank(shop);
        escrow.delivered(id);
        _settleAt(id);
        _closed(id, 800e6, 100e6);
    }

    function test_closingTheShop_doesNotTouchOpenOrders() public {
        uint256 id = _shipped(100e6);
        vm.prank(sarrafA);
        escrow.setShop(shop, false);
        vm.startPrank(shop);
        escrow.delivered(id);
        vm.stopPrank();
        _settleAt(id);
        _closed(id, 800e6, 100e6);
    }

    function test_shipDaysBounds_andBuyerSeesTheSame() public {
        vm.startPrank(shop);
        vm.expectRevert("Shop: ship days");
        escrow.setShipDays(8);
        vm.expectRevert("Shop: ship days");
        escrow.setShipDays(0);
        escrow.setShipDays(3);
        vm.stopPrank();
        vm.prank(buyer);
        vm.expectRevert("Shop: ship days changed");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, _data(shop, 7));
    }

    // ---------------------------------------------------------- custody rules

    function test_strayAndForgedDepositsRejected() public {
        vm.startPrank(buyer);
        vm.expectRevert("Shop: not an order");
        iou.safeTransferFrom(buyer, address(escrow), tid, 1e6, "");
        vm.expectRevert("Shop: not an order");
        iou.safeTransferFrom(buyer, address(escrow), tid, 0, _data(shop, 7));
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amounts = new uint256[](1);
        ids[0] = tid;
        amounts[0] = 1e6;
        vm.expectRevert("Shop: one tranche per order");
        iou.safeBatchTransferFrom(buyer, address(escrow), ids, amounts, _data(shop, 7));
        vm.expectRevert("Shop: not hawala");
        escrow.onERC1155Received(buyer, buyer, tid, 1e6, _data(shop, 7));
        vm.stopPrank();
        vm.prank(sarrafA);
        pool.issue(shop, 1e6);
        vm.prank(shop);
        vm.expectRevert("Shop: own shop");
        iou.safeTransferFrom(shop, address(escrow), tid, 0 + 1, _data(shop, 7));
    }

    function test_strangersCanDoNothing() public {
        uint256 id = _delivered(100e6);
        vm.startPrank(outsider);
        vm.expectRevert("Shop: not the buyer");
        escrow.confirm(id);
        vm.expectRevert("Shop: not the buyer");
        escrow.reportProblem(id, 0);
        vm.expectRevert("Shop: not the shop");
        escrow.refund(id);
        vm.expectRevert("Shop: not a party");
        escrow.addEvidence(id, 0);
        vm.expectRevert("Shop: not due");
        escrow.settle(id);
        vm.expectRevert("Shop: not due");
        escrow.settle(99);
        vm.expectRevert("Shop: nothing to claim");
        escrow.claim(tid, 1);
        vm.stopPrank();
    }

    function test_nothingActsOnAClosedOrder() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.confirm(id);
        vm.prank(buyer);
        vm.expectRevert("Shop: wrong status");
        escrow.confirm(id);
        vm.prank(shop);
        vm.expectRevert("Shop: wrong status");
        escrow.refund(id);
        vm.expectRevert("Shop: not due");
        escrow.settle(id);
    }

    function test_escrowHoldsFarMoreThanTheNoWordsLimit_andAnyWalletCap() public {
        vm.prank(maintainer);
        guard.setDefaultWalletCap(1_000e6);
        gate.set(buyer, true);
        gate.set(shop, true);
        for (uint256 i; i < 4; ++i) {
            vm.prank(sarrafA);
            pool.issue(buyer, 100e6);
            _pay(900e6 - (i == 0 ? 0 : 800e6));
        }
        assertGt(_bal(address(escrow)), 1_000e6);
    }

    // ------------------------------------------------ the recovery words rule

    function test_shopWithoutWords_cannotAcceptUpTo1000() public {
        vm.prank(sarrafA);
        pool.issue(buyer, 99e6); // 999
        uint256 a = _pay(600e6);
        uint256 b = _pay(399e6);
        vm.startPrank(shop);
        escrow.accept(a);
        escrow.accept(b); // 999 pending
        vm.stopPrank();
        vm.prank(sarrafA);
        pool.issue(buyer, 1e6);
        uint256 c = _pay(1e6);
        vm.prank(shop);
        vm.expectRevert("Shop: save recovery words first");
        escrow.accept(c);
        gate.set(shop, true);
        vm.prank(shop);
        escrow.accept(c);
    }

    function test_releaseTheShopCannotTake_isHeldAndClaimed_neverToTheBuyer() public {
        uint256 id = _delivered(100e6);
        vm.prank(sarrafA);
        pool.issue(shop, 950e6);
        vm.warp(block.timestamp + 7 days);
        escrow.settle(id);
        assertEq(uint256(_status(id)), uint256(ShopEscrow.Status.Closed));
        assertEq(escrow.owed(shop, tid), 100e6);
        assertEq(_bal(buyer), 800e6);
        assertEq(_bal(address(escrow)), 100e6);
        vm.prank(shop);
        vm.expectRevert("IouToken: recovery words needed");
        escrow.claim(tid, 100e6);
        vm.prank(buyer);
        vm.expectRevert("Shop: nothing to claim");
        escrow.claim(tid, 100e6);
        gate.set(shop, true);
        vm.prank(shop);
        escrow.claim(tid, 100e6);
        assertEq(_bal(shop), 1_050e6);
        assertEq(_bal(address(escrow)), 0);
    }

    function test_splitWhereOneSideCannotReceive_theOtherIsStillPaid() public {
        uint256 id = _delivered(100e6);
        vm.prank(sarrafA);
        pool.issue(buyer, 199e6); // 999
        vm.prank(buyer);
        escrow.reportProblem(id, 0);
        vm.prank(shop);
        escrow.answer(id, 30e6, 0);
        vm.prank(buyer);
        escrow.acceptAnswer(id);
        assertEq(escrow.owed(buyer, tid), 30e6);
        assertEq(_bal(shop), 70e6);
    }

    function test_pause_closesIntoOwed() public {
        uint256 id = _delivered(100e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(maintainer);
        guard.pause();
        escrow.settle(id);
        assertEq(escrow.owed(shop, tid), 100e6);
        vm.prank(shop);
        vm.expectRevert("Guard: paused");
        escrow.claim(tid, 100e6);
        vm.warp(block.timestamp + 72 hours);
        vm.prank(shop);
        escrow.claim(tid, 100e6);
        assertEq(_bal(shop), 100e6);
    }

    /// A bundler gives a sponsored call little more than it uses.
    function test_releaseNeedsNoSpareGas() public {
        uint256 id = _delivered(100e6);
        vm.warp(block.timestamp + 7 days);
        uint256 snap = vm.snapshotState();
        uint256 before = gasleft();
        escrow.settle(id);
        uint256 used = before - gasleft();
        vm.revertToState(snap);
        escrow.settle{gas: used + used / 10}(id);
        _closed(id, 800e6, 100e6);
    }

    function test_starvedGasCannotPushAPayoutIntoOwed() public {
        uint256 id = _delivered(100e6);
        vm.warp(block.timestamp + 7 days);
        for (uint256 g = 30_000; g <= 400_000; g += 5_000) {
            uint256 snap = vm.snapshotState();
            try escrow.settle{gas: g}(id) {
                assertEq(escrow.owed(shop, tid), 0, "starved into owed");
            } catch {}
            vm.revertToState(snap);
        }
    }
}

/// A buyer account that tries to take twice from inside the token's callback.
contract Greedy {
    ShopEscrow internal e;
    uint256 public target;
    bytes public lastError;
    uint256 public tries;

    constructor(ShopEscrow e_) {
        e = e_;
    }

    function pay(IouToken iou, uint256 tid, uint256 amount, address shop) external {
        iou.safeTransferFrom(address(this), address(e), tid, amount, abi.encode(shop, bytes32(0), uint8(7)));
    }

    function cancel(uint256 id) external {
        target = id;
        e.cancel(id);
    }

    function onERC1155Received(address, address, uint256 tid, uint256, bytes calldata) external returns (bytes4) {
        if (target != 0 && tries++ == 0) {
            try e.cancel(target) {
                revert("took twice");
            } catch {}
            try e.settle(target) {
                revert("settled twice");
            } catch {}
            try e.claim(tid, 1) {
                revert("claimed");
            } catch {}
        }
        return this.onERC1155Received.selector;
    }
}

/// A buyer account that burns whatever gas it is given when paid.
contract GasBomb {
    bool public armed;

    function pay(IouToken iou, address escrow, uint256 tid, uint256 amount, address shop) external {
        iou.safeTransferFrom(address(this), escrow, tid, amount, abi.encode(shop, bytes32(0), uint8(7)));
        armed = true;
    }

    function acceptAnswer(ShopEscrow e, uint256 id) external {
        e.acceptAnswer(id);
    }

    function report(ShopEscrow e, uint256 id) external {
        e.reportProblem(id, 0);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external view returns (bytes4) {
        while (armed) {}
        return this.onERC1155Received.selector;
    }
}

contract ShopEscrowReentrancyTest is ShopBase {
    function test_gasBombingBuyer_cannotBlockTheShopsShare() public {
        GasBomb g = new GasBomb();
        vm.prank(buyer);
        iou.safeTransferFrom(buyer, address(g), tid, 100e6, "");
        g.pay(iou, address(escrow), tid, 100e6, shop);
        vm.startPrank(shop);
        escrow.accept(1);
        escrow.ship(1, 0);
        vm.stopPrank();
        g.report(escrow, 1);
        vm.prank(shop);
        escrow.answer(1, 30e6, 0);
        vm.warp(block.timestamp + 7 days);
        escrow.settle{gas: 1_000_000}(1);
        assertEq(_bal(shop), 70e6, "shop paid");
        assertEq(escrow.owed(address(g), tid), 30e6, "the bomb's share waits");
    }

    function test_recipientCannotReenter() public {
        Greedy g = new Greedy(escrow);
        vm.prank(buyer);
        iou.safeTransferFrom(buyer, address(g), tid, 100e6, "");
        _pay(100e6); // somebody else's money in the pot
        g.pay(iou, tid, 100e6, shop);
        g.cancel(2);
        assertEq(iou.balanceOf(address(g), tid), 100e6);
        assertEq(_bal(address(escrow)), 100e6);
        assertEq(g.tries(), 1);
    }
}

/// Random moves by everyone; the pot must always equal what is open or owed.
contract ShopEscrowInvariantTest is ShopBase {
    function setUp() public override {
        super.setUp();
        targetContract(address(this));
        bytes4[] memory s = new bytes4[](3);
        s[0] = this.payStep.selector;
        s[1] = this.step.selector;
        s[2] = this.wait.selector;
        targetSelector(FuzzSelector(address(this), s));
    }

    function payStep(uint96 amount) external {
        uint256 bal = _bal(buyer);
        if (bal == 0) return;
        _pay(1 + amount % (bal < 100e6 ? bal : 100e6));
    }

    function wait(uint32 by) external {
        vm.warp(block.timestamp + by % 10 days);
    }

    function step(uint8 action, uint8 who, uint256 idSeed, uint96 amount) external {
        if (escrow.orderCount() == 0) return;
        uint256 id = 1 + idSeed % escrow.orderCount();
        address[4] memory actors = [buyer, shop, sarrafA, maintainer];
        uint256 value = amount % (escrow.orderOf(id).amount + 1);
        bytes memory call;
        uint256 a = action % 14;
        if (a == 0) call = abi.encodeCall(escrow.cancel, (id));
        else if (a == 1) call = abi.encodeCall(escrow.accept, (id));
        else if (a == 2) call = abi.encodeCall(escrow.ship, (id, bytes32(0)));
        else if (a == 3) call = abi.encodeCall(escrow.delivered, (id));
        else if (a == 4) call = abi.encodeCall(escrow.confirm, (id));
        else if (a == 5) call = abi.encodeCall(escrow.reportProblem, (id, bytes32(0)));
        else if (a == 6) call = abi.encodeCall(escrow.refund, (id));
        else if (a == 7) call = abi.encodeCall(escrow.answer, (id, value, bytes32(0)));
        else if (a == 8) call = abi.encodeCall(escrow.acceptAnswer, (id));
        else if (a == 9) call = abi.encodeCall(escrow.dispute, (id, bytes32(0)));
        else if (a == 10) call = abi.encodeCall(escrow.decide, (id, value, bytes32(0)));
        else if (a == 11) call = abi.encodeCall(escrow.appeal, (id, bytes32(0)));
        else if (a == 12) call = abi.encodeCall(escrow.settle, (id));
        else call = abi.encodeCall(escrow.claim, (tid, value));
        vm.prank(actors[who % 4]);
        (bool ok,) = address(escrow).call(call);
        ok;
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 200
    function invariant_potEqualsOpenPlusOwed() public view {
        uint256 open;
        uint256 pending;
        for (uint256 i = 1; i <= escrow.orderCount(); ++i) {
            ShopEscrow.Order memory o = escrow.orderOf(i);
            if (o.status == ShopEscrow.Status.Closed) continue;
            open += o.amount;
            if (o.status != ShopEscrow.Status.Paid) pending += o.amount;
            assertGt(escrow.dueAt(i), 0, "every open order has a timeout");
        }
        assertEq(_bal(address(escrow)), open + escrow.owed(buyer, tid) + escrow.owed(shop, tid));
        assertEq(escrow.pendingOf(shop), pending);
        assertEq(_bal(buyer) + _bal(shop) + _bal(address(escrow)), 900e6);
    }
}
