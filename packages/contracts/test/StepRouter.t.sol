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

    /// A sale at a representative: 60 of the sarraf's toman, 40 of its own.
    function _twoPartSale() internal returns (uint256 id) {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(60e6, rep, sarrafA);
        l[1] = TomanEscrow.Leg(40e6, rep, rep);
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(0), l));
        id = toman.dealCount();
    }

    function _manyCall(uint256 id, uint256 parts) internal view returns (bytes memory) {
        uint256[] memory ids = new uint256[](parts);
        for (uint256 i; i < parts; ++i) ids[i] = i;
        return _exec(address(toman), 0, abi.encodeCall(toman.markSentMany, (id, ids, keccak256("r"), keccak256("c"))));
    }

    /// One bank transfer for both parts is reported with one call: as
    /// protected as the one-part form, and out of the same tries.
    function test_toman_markSentMany_isSponsoredLikeMarkSent() public {
        uint256 id = _twoPartSale();
        vm.prank(sarrafA);
        registry.removeMember(rep);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(rep, _manyCall(id, 2)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "the deal's sarraf pays");
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 fund = pm.maintainerFund();
        cost = _run(_op(rep, _exec(address(toman), 0, abi.encodeCall(toman.markSent, (id, 1, bytes32(0), bytes32(0))))));
        assertLe(pm.maintainerFund(), fund - cost, "the maintainer pays");
        _refused(_op(rep, _manyCall(id, 2)), "Toman: step budget");
        bytes4 step = toman.markSent.selector;
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(0), step, rep))), 1);
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(1), step, rep))), 2);
        assertEq(router.stepsOn(sarrafA, rep, block.timestamp / 1 days), 2, "one step a call");
    }

    /// Every part must be the caller's and due; nothing is counted otherwise.
    function test_toman_markSentMany_onlyDuePartsOfThePayer() public {
        uint256 id = _twoPartSale();
        uint256 late = _twoPartSale();
        vm.startPrank(sarrafA);
        registry.removeMember(rep);
        registry.removeMember(cust);
        vm.stopPrank();
        string memory no = "Paymaster: not a member";
        _refused(_op(cust, _manyCall(id, 2)), no); // not the payer
        _refused(_op(rep, _manyCall(id, 0)), no); // no parts
        _refused(_op(rep, _manyCall(id, 3)), no); // no such part
        // A list that does not fill the call exactly, or says it is longer.
        bytes memory data =
            abi.encodeWithSelector(toman.markSentMany.selector, id, 128, bytes32(0), bytes32(0), 1, 0);
        _refused(_op(rep, _exec(address(toman), 0, bytes.concat(data, bytes32(0)))), no);
        data = abi.encodeWithSelector(toman.markSentMany.selector, id, 128, bytes32(0), bytes32(0), type(uint256).max, 0);
        _refused(_op(rep, _exec(address(toman), 0, data)), no);
        // One part already sent: the ordinary path answers, and no try is used.
        vm.prank(rep);
        toman.markSent(id, 1, 0, 0);
        vm.prank(address(pm));
        assertEq(router.takeBuyerStep(rep, _manyCall(id, 2)), address(0));
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(0), toman.markSent.selector, rep))), 0);
        // Too late for both.
        vm.warp(toman.dealOf(late).payBy);
        _refused(_op(rep, _manyCall(late, 2)), no);
    }

    function test_toman_budget_twoTriesPerStep() public {
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        _run(_op(cust, _disputeCall(id)));
        _run(_op(cust, _disputeCall(id)));
        _refused(_op(cust, _disputeCall(id)), "Toman: step budget");
        assertEq(router.stepTries(keccak256(abi.encode(id, uint256(0), toman.dispute.selector, cust))), 2);
    }

    /// M1: the other side's tries are its own; it cannot use up the customer's.
    function test_toman_counterpartyCannotBurnYourTries() public {
        uint256 id = _sentSale();
        vm.startPrank(sarrafA);
        registry.removeMember(cust);
        registry.removeMember(rep);
        vm.stopPrank();
        bytes memory bad = _exec(address(toman), 0, abi.encodeCall(toman.dispute, (id, 0, uint8(0), bytes32(0))));
        _run(_op(rep, bad));
        _run(_op(rep, bad));
        _refused(_op(rep, bad), "Toman: step budget");
        _run(_op(cust, _disputeCall(id)));
    }

    /// M2: one account's steps do not use up another's day at the same sarraf.
    function test_toman_dailyBudgetPerAccount() public {
        uint256[] memory ids = new uint256[](11);
        for (uint256 i; i < 11; ++i) {
            TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
            l[0] = TomanEscrow.Leg(1, rep, sarrafA);
            vm.prank(cust);
            iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 1, abi.encode(uint8(1), sarrafA, uint256(0), l));
            ids[i] = toman.dealCount();
        }
        uint256 id = _sentSaleBy(rep);
        vm.startPrank(sarrafA);
        registry.removeMember(rep);
        registry.removeMember(cust);
        vm.stopPrank();
        for (uint256 i; i < 10; ++i) {
            _run(_op(rep, _exec(address(toman), 0, abi.encodeCall(toman.markSent, (ids[i], 0, bytes32(0), bytes32(0))))));
        }
        _refused(
            _op(rep, _exec(address(toman), 0, abi.encodeCall(toman.markSent, (ids[10], 0, bytes32(0), bytes32(0))))),
            "Toman: step budget"
        );
        // The customer's own day is untouched.
        _run(_op(cust, _disputeCall(id)));
    }

    function _sentSaleBy(address payer) internal returns (uint256 id) {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(100e6, payer, sarrafA);
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(0), l));
        id = toman.dealCount();
        vm.prank(payer);
        toman.markSent(id, 0, keccak256(abi.encode("r2", id)), 0);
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
        // settle is not a sponsored step (anyone may call it; the keeper does).
        vm.warp(block.timestamp + 3 days);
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
        // Once disputed (for real), drawing the judges is a party's step.
        vm.prank(cust);
        toman.dispute(id, 0, 1, 0);
        vm.roll(block.number + 2);
        bytes memory draw = _exec(address(toman), 0, abi.encodeCall(toman.drawJudges, (id, 0)));
        _run(_op(rep, draw));
        _refused(_op(recipient1, draw), "Paymaster: not a member");
    }

    /// The customer is paid out (flow 4 shape: the customer is the payee).
    function test_toman_payOut_byTheCustomer() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(60e6, rep, sarrafA);
        l[1] = TomanEscrow.Leg(40e6, rep, sarrafA);
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(1 days), l));
        uint256 id = toman.dealCount();
        vm.startPrank(rep);
        toman.markSent(id, 0, keccak256("p0"), 0);
        toman.markSent(id, 1, keccak256("p1"), 0);
        vm.stopPrank();
        vm.startPrank(cust);
        toman.confirm(id, 0);
        toman.dispute(id, 1, 1, 0);
        vm.stopPrank();
        vm.prank(sarrafA);
        registry.removeMember(cust);
        bytes memory pay = _exec(address(toman), 0, abi.encodeCall(toman.payOut, (id)));
        _run(_op(cust, pay));
        _refused(_op(recipient1, pay), "Paymaster: not a member");
    }

    function test_toman_ordinaryStep_paidByTheCallersSarraf() public {
        uint256 id = _sentSale();
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(cust, _exec(address(toman), 0, abi.encodeCall(toman.confirm, (id, 0)))));
        assertLe(pm.tankOf(sarrafA), tank - cost);
    }

    /// Verification of PR #131: with the deal's sarraf's tank empty the
    /// maintainer pays, so per-account budgets alone let sybil parties of one
    /// sarraf's deals drain the maintainer's balance. Those steps share 20 a
    /// day per paying sarraf.
    function test_toman_maintainerPaidSteps_boundedPerSarrafPerDay() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 n = router.MAINTAINER_STEPS_PER_DAY() + 1;
        address[] memory reps = new address[](n);
        uint256[] memory ids = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            reps[i] = makeAddr(string.concat("sybilRep", vm.toString(i)));
            _addMember(sarrafA, reps[i]);
            TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
            l[0] = TomanEscrow.Leg(1, reps[i], sarrafA);
            vm.prank(cust);
            iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 1, abi.encode(uint8(1), sarrafA, uint256(0), l));
            ids[i] = toman.dealCount();
        }
        uint256 fund = pm.maintainerFund();
        for (uint256 i; i + 1 < n; ++i) {
            _run(_op(reps[i], _exec(address(toman), 0, abi.encodeCall(toman.markSent, (ids[i], 0, bytes32(0), bytes32(0))))));
        }
        assertLt(pm.maintainerFund(), fund, "the maintainer paid");
        _refused(
            _op(reps[n - 1], _exec(address(toman), 0, abi.encodeCall(toman.markSent, (ids[n - 1], 0, bytes32(0), bytes32(0))))),
            "Toman: maintainer budget"
        );
        assertEq(router.maintainerStepsOn(sarrafA, block.timestamp / 1 days), n - 1);
    }

    /// The attack on "silence is receipt": a sarraf leaves its tank empty,
    /// removes the customer and uses up the shared daily budget, so the
    /// customer's own step is refused until silence would release the hawala.
    /// The signed answer needs neither a tank nor a budget.
    function test_toman_budgetUsedUp_customerStillAnswers_bySignature() public {
        (address seller, uint256 pk) = makeAddrAndKey("seller");
        _addMember(sarrafA, seller);
        vm.startPrank(sarrafA);
        pool.issue(seller, 100e6);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        vm.stopPrank();
        uint256 n = router.MAINTAINER_STEPS_PER_DAY();
        for (uint256 i; i < n; ++i) {
            address r = makeAddr(string.concat("burner", vm.toString(i)));
            _addMember(sarrafA, r);
            TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
            l[0] = TomanEscrow.Leg(1, r, sarrafA);
            vm.prank(cust);
            iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 1, abi.encode(uint8(1), sarrafA, uint256(0), l));
            uint256 x = toman.dealCount();
            _run(_op(r, _exec(address(toman), 0, abi.encodeCall(toman.markSent, (x, 0, bytes32(0), bytes32(0))))));
        }
        TomanEscrow.Leg[] memory leg = new TomanEscrow.Leg[](1);
        leg[0] = TomanEscrow.Leg(100e6, rep, sarrafA);
        vm.prank(seller);
        iou.safeTransferFrom(seller, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(0), leg));
        uint256 id = toman.dealCount();
        vm.prank(rep);
        toman.markSent(id, 0, keccak256("fake receipt"), keccak256("fake code"));
        vm.prank(sarrafA);
        registry.removeMember(seller);
        _refused(_op(seller, _disputeCall(id)), "Toman: maintainer budget");
        (uint8 v, bytes32 r_, bytes32 s_) = vm.sign(pk, toman.notReceivedDigest(id, 0, 1));
        vm.prank(recipient1);
        toman.disputeBySignature(id, 0, 1, abi.encodePacked(r_, s_, v));
        assertEq(uint8(toman.partOf(id, 0).state), uint8(TomanEscrow.State.Disputed));
    }

    /// "Not received" is a due step until the hawala is paid out: also once
    /// silence counted as receipt, while the deal's other part is still open.
    function test_toman_disputeAfterSilence_isStillSponsored() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(60e6, rep, sarrafA);
        l[1] = TomanEscrow.Leg(40e6, rep, sarrafA);
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 100e6, abi.encode(uint8(1), sarrafA, uint256(7 days), l));
        uint256 id = toman.dealCount();
        vm.startPrank(rep);
        toman.markSent(id, 0, keccak256("r0"), keccak256("c0"));
        toman.markSent(id, 1, keccak256("r1"), keccak256("c1"));
        vm.stopPrank();
        vm.warp(block.timestamp + 3 days);
        toman.settle(id, 0);
        vm.prank(sarrafA);
        registry.removeMember(cust);
        _run(_op(cust, _disputeCall(id)));
        bytes4 step = toman.dispute.selector;
        assertEq(router.partyStep(id, 0, sarrafA, step), address(0), "a sale's hawala is not the sarraf's");
        // Once the last open part is confirmed both are paid out: no step any more.
        vm.prank(cust);
        toman.confirm(id, 1);
        assertEq(router.partyStep(id, 0, cust, step), address(0));
        assertEq(router.partyStep(id, 1, cust, step), address(0));
    }

    /// When a customer buys, the sarraf whose hawala it is may stop its
    /// release: from its own tank, and if it lost its certificate and its tank
    /// is empty, at the maintainer's cost. It has none of the two sides' steps.
    function test_toman_purchase_theSarrafsOwnDispute() public {
        pool.initHandOutEscrow(address(toman));
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(50e6, rep, address(0));
        vm.prank(sarrafA);
        iou.safeTransferFrom(sarrafA, address(toman), _id(sarrafA), 50e6, abi.encode(uint8(2), cust, uint256(0), l));
        uint256 id = toman.dealCount();
        bytes4 step = toman.dispute.selector;
        assertEq(router.partyStep(id, 0, sarrafA, step), address(0), "not marked sent yet");
        assertEq(router.partyStep(id, 0, sarrafA, toman.markSent.selector), address(0));
        vm.prank(cust);
        toman.markSent(id, 0, keccak256("r"), keccak256("c"));
        assertEq(router.partyStep(id, 0, sarrafA, step), sarrafA);
        assertEq(router.partyStep(id, 0, sarrafB, step), address(0));
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(sarrafA, _disputeCall(id)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "its own tank");
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        vm.mockCall(
            address(sarrafRegistry), abi.encodeCall(ICertification.holdsCertificate, (sarrafA)), abi.encode(false)
        );
        uint256 fund = pm.maintainerFund();
        cost = _run(_op(sarrafA, _disputeCall(id)));
        assertLe(pm.maintainerFund(), fund - cost, "the maintainer pays");
        vm.prank(sarrafA);
        toman.dispute(id, 0, 1, 0);
        assertEq(router.partyStep(id, 0, sarrafA, toman.addEvidence.selector), address(0));
        assertEq(router.partyStep(id, 0, sarrafA, toman.refuseJudge.selector), address(0));
    }

    /// With the tank able to pay, only the per-account budgets apply.
    function test_toman_tankPaidSteps_noSharedCap() public {
        uint256 n = router.MAINTAINER_STEPS_PER_DAY() + 1;
        for (uint256 i; i < n; ++i) {
            address r = makeAddr(string.concat("rep", vm.toString(i)));
            _addMember(sarrafA, r);
            TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
            l[0] = TomanEscrow.Leg(1, r, sarrafA);
            vm.prank(cust);
            iou.safeTransferFrom(cust, address(toman), _id(sarrafA), 1, abi.encode(uint8(1), sarrafA, uint256(0), l));
            uint256 id = toman.dealCount();
            vm.prank(sarrafA);
            registry.removeMember(r);
            _run(_op(r, _exec(address(toman), 0, abi.encodeCall(toman.markSent, (id, 0, bytes32(0), bytes32(0))))));
        }
        assertEq(router.maintainerStepsOn(sarrafA, block.timestamp / 1 days), 0);
    }

    /// A step the tank covers is charged like any op; what is held back for
    /// account security is used only when nothing else is left.
    function test_toman_coveredStep_leavesTheReserve() public {
        uint256 held = pm.RESERVE_PER_MEMBER();
        pm.depositLocked{value: held}(sarrafA);
        uint256 id = _sentSale();
        vm.prank(sarrafA);
        registry.removeMember(cust); // one member left
        uint256 free = pm.withdrawable(sarrafA);
        uint256 cost = _run(_op(cust, _disputeCall(id)));
        assertEq(pm.lockedOf(sarrafA), held);
        assertLe(pm.withdrawable(sarrafA), free - cost);

        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 fund = pm.maintainerFund();
        cost = _run(_op(cust, _disputeCall(id)));
        assertLe(pm.lockedOf(sarrafA), held - cost);
        assertEq(pm.maintainerFund(), fund);
        assertEq(router.maintainerStepsOn(sarrafA, block.timestamp / 1 days), 1, "counted for the sarraf");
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
        _checkShop(sarrafA, rep);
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
