// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {ShopEscrow, IShopIou, IShopMembers, IShopSarrafs} from "../src/ShopEscrow.sol";
import {TomanEscrow, ITomanIou, ITomanMembers, ITomanSarrafs} from "../src/TomanEscrow.sol";
import {StepRouter} from "../src/StepRouter.sol";
import {
    DovizirPaymaster, IEntryPointV06, IMembership, ICertification, IRecoveryRequests
} from "../src/DovizirPaymaster.sol";

/// The paymaster's one escrow slot holds the router: shop steps keep working
/// exactly as before, and a toman party's due steps are sponsored too.
contract StepRouterTest is PaymasterBase {
    ShopEscrow internal shop;
    TomanEscrow internal toman;
    StepRouter internal router;

    address internal cust; // memberA1
    address internal rep; //  memberA2

    function setUp() public override {
        super.setUp();
        shop = new ShopEscrow(
            IShopIou(address(iou)), IShopMembers(address(registry)), IShopSarrafs(address(sarrafRegistry)), maintainer
        );
        toman = new TomanEscrow(
            ITomanIou(address(iou)), ITomanMembers(address(registry)), ITomanSarrafs(address(sarrafRegistry))
        );
        router = new StepRouter(address(shop), address(toman));
        address[] memory t = new address[](4);
        t[0] = address(iou);
        t[1] = address(registry);
        t[2] = address(shop);
        t[3] = address(toman);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config(
                IEntryPointV06(address(ep)), maintainer, factory, IMembership(address(registry)),
                ICertification(address(sarrafRegistry)), IRecoveryRequests(address(rec)), address(usdt),
                OPS, SARRAF_OPS, 0.01 ether, 400_000, 1_500_000, 1_000_000, 2 gwei, 0.01 gwei
            ),
            t
        );
        pm.initShopEscrow(address(router));
        shop.initPaymaster(address(router));
        router.initPaymaster(address(pm));
        pm.deposit{value: 1 ether}();
        pm.depositFor{value: 1 ether}(sarrafA);
        cust = memberA1;
        rep = memberA2;
        _addMember(sarrafA, rep);
        vm.prank(sarrafA);
        pool.issue(cust, 900e6);
    }

    // ---------------------------------------------------------------- toman

    function _sentSale() internal returns (uint256 id) {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(100e6, rep, sarrafA);
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(0), l));
        id = toman.dealCount();
        vm.prank(rep);
        toman.markSent(id, 0, keccak256(abi.encode("r", id)), 0);
    }

    function _disputeCall(uint256 id) internal view returns (bytes memory) {
        return _exec(address(toman), 0, abi.encodeCall(toman.dispute, (id, 0, uint8(1), bytes32(0))));
    }

    function test_toman_removedCustomer_canDispute_paidByTheDealsSarraf() public {
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(cust, _disputeCall(id)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "the deal's sarraf pays");
        _assertSolvent(_desks(sarrafA));
    }

    function test_toman_emptiedTank_maintainerPays() public {
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 fund = pm.maintainerFund();
        uint256 cost = _run(_op(cust, _disputeCall(id)));
        assertLe(pm.maintainerFund(), fund - cost, "the maintainer pays");
    }

    function test_toman_budget_twoTriesPerStep() public {
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        _run(_op(cust, _disputeCall(id)));
        _run(_op(cust, _disputeCall(id)));
        _refused(_op(cust, _disputeCall(id)), "Toman: step budget");
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(0), toman.dispute.selector))), 2);
    }

    function test_toman_onlyDueStepsOfAParty_areSponsored() public {
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        // Not a step, not the right state, another account, two calls.
        _refused(_op(cust, _exec(address(toman), 0, abi.encodeCall(toman.confirm, (id, 0)))), "Paymaster: not a member");
        _refused(
            _op(cust, _exec(address(toman), 0, abi.encodeCall(toman.addEvidence, (id, 0, bytes32(uint256(1)))))),
            "Paymaster: not a member"
        );
        vm.prank(sarrafA);
        registry.removeMember(rep);
        _refused(
            _op(rep, _exec(address(toman), 0, abi.encodeCall(toman.settle, (id, 0)))), "Paymaster: not a member"
        );
        DovizirPaymaster.Call[] memory two = new DovizirPaymaster.Call[](2);
        bytes memory data = abi.encodeCall(toman.dispute, (id, 0, uint8(1), bytes32(0)));
        two[0] = DovizirPaymaster.Call(address(toman), 0, data);
        two[1] = DovizirPaymaster.Call(address(toman), 0, data);
        _refused(_op(cust, _batch(two)), "Paymaster: not a member");
        // A one-call batch is fine.
        DovizirPaymaster.Call[] memory one = new DovizirPaymaster.Call[](1);
        one[0] = two[0];
        _run(_op(cust, _batch(one)));
        // 48 hours on, settling is a party's due step.
        vm.warp(block.timestamp + 48 hours);
        _run(_op(rep, _exec(address(toman), 0, abi.encodeCall(toman.settle, (id, 0)))));
        // A stranger's settle is not.
        _refused(
            _op(recipient1, _exec(address(toman), 0, abi.encodeCall(toman.settle, (id, 0)))),
            "Paymaster: not a member"
        );
    }

    function test_toman_ordinaryStep_paidByTheCallersSarraf() public {
        uint256 id = _sentSale();
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(cust, _exec(address(toman), 0, abi.encodeCall(toman.confirm, (id, 0)))));
        assertLe(pm.tankOf(sarrafA), tank - cost);
    }

    // ----------------------------------------------------------------- shop

    function _falselyDelivered() internal returns (uint256 id) {
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(shop), _id(sarrafA), 100e6, abi.encode(rep, bytes32(0), uint8(7)));
        id = shop.orderCount();
        vm.startPrank(rep);
        shop.accept(id);
        shop.ship(id, 0);
        shop.delivered(id);
        vm.stopPrank();
    }

    function test_shop_throughTheRouter_unchanged() public {
        vm.prank(sarrafA);
        shop.setShop(rep, true);
        uint256 id = _falselyDelivered();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        bytes memory report = _exec(address(shop), 0, abi.encodeCall(shop.reportProblem, (id, bytes32(0))));
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(cust, report));
        assertLe(pm.tankOf(sarrafA), tank - cost, "the judge pays");
        _run(_op(cust, report));
        _refused(_op(cust, report), "Shop: buyer step budget");
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(0), bytes4(0)))), 0, "shop keeps its own");
    }

    // --------------------------------------------------------------- router

    function test_router_onlyThePaymaster_andOnce() public {
        vm.expectRevert("Router: not the paymaster");
        router.takeBuyerStep(cust, "");
        vm.expectRevert("Router: not allowed");
        router.initPaymaster(address(1));
        vm.prank(address(pm));
        assertEq(router.takeBuyerStep(cust, _exec(address(iou), 0, "")), address(0), "other targets: zero");
        vm.prank(address(pm));
        assertEq(router.takeBuyerStep(cust, hex"00"), address(0));
    }

    function test_shop_onlyAcceptsTheRouter() public {
        vm.expectRevert("Shop: not the paymaster");
        shop.takeBuyerStep(cust, "");
    }
}
