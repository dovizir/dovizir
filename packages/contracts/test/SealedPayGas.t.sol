// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {ShopEscrow, IShopIou, IShopMembers, IShopSarrafs} from "../src/ShopEscrow.sol";
import {TomanEscrow, ITomanIou, ITomanMembers, ITomanSarrafs} from "../src/TomanEscrow.sol";
import {SealedPay, ISealedIou, ISealedMembers, ISealedSarrafs} from "../src/SealedPay.sol";
import {StepRouter} from "../src/StepRouter.sol";
import {
    DovizirPaymaster, IEntryPointV06, IMembership, ICertification, IRecoveryRequests, UserOperation
} from "../src/DovizirPaymaster.sol";

/// Who pays the gas of opening a sealed payment: the payer's sarraf, and only
/// for real payments of our own server.
contract SealedPayGasTest is PaymasterBase {
    SealedPay internal pay;
    TomanEscrow internal toman;
    StepRouter internal router;
    address internal opener = makeAddr("opener");
    uint256 internal tid;
    uint256 internal n;

    function setUp() public override {
        super.setUp();
        ShopEscrow shop = new ShopEscrow(
            IShopIou(address(iou)), IShopMembers(address(registry)), IShopSarrafs(address(sarrafRegistry)), maintainer
        );
        toman = new TomanEscrow(
            ITomanIou(address(iou)), ITomanMembers(address(registry)), ITomanSarrafs(address(sarrafRegistry))
        );
        pay = new SealedPay(
            ISealedIou(address(iou)), ISealedMembers(address(registry)), ISealedSarrafs(address(sarrafRegistry)),
            maintainer, opener
        );
        router = new StepRouter(address(shop), address(toman));
        address[] memory t = new address[](4);
        t[0] = address(iou);
        t[1] = address(registry);
        t[2] = address(pay);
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
        router.initPaymaster(address(pm));
        router.initSealedPay(address(pay));
        pm.deposit{value: 1 ether}();
        pm.depositFor{value: 1 ether}(sarrafA);
        vm.prank(sarrafA);
        pool.issue(memberA1, 900e6);
        tid = _id(sarrafA);
    }

    struct Sent {
        address payer;
        bytes32 salt;
        bytes32 seal;
    }

    function _paid(address payer) internal returns (Sent memory s) {
        s.payer = payer;
        s.salt = bytes32(++n);
        s.seal = pay.sealOf(payer, tid, 1e6, recipient1, s.salt);
        vm.prank(payer);
        iou.safeTransferFrom(payer, address(pay), tid, 1e6, abi.encode(s.seal));
    }

    function _openCall(Sent memory s) internal view returns (bytes memory) {
        return _exec(address(pay), 0, abi.encodeCall(pay.open, (s.payer, tid, 1e6, recipient1, s.salt)));
    }

    function _refundCall(Sent memory s) internal view returns (bytes memory) {
        return _exec(address(pay), 0, abi.encodeCall(pay.refund, (s.payer, tid, 1e6, s.seal)));
    }

    function test_opening_isPaidByThePayersSarraf() public {
        Sent memory s = _paid(memberA1);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 fund = pm.maintainerFund();
        uint256 cost = _run(_op(opener, _openCall(s)));
        assertLe(pm.tankOf(sarrafA), tank - cost);
        assertEq(pm.maintainerFund(), fund);
        assertEq(router.maintainerSealedOn(_today()), 0);
        _assertSolvent(_desks(sarrafA));
    }

    function test_returning_isPaidByThePayersSarraf() public {
        Sent memory s = _paid(memberA1);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(opener, _refundCall(s)));
        assertLe(pm.tankOf(sarrafA), tank - cost);
    }

    /// Everything else the opener, or anybody, might ask to have paid.
    function test_nothingElseIsSponsored() public {
        Sent memory s = _paid(memberA1);
        string memory no = "Paymaster: not a member";
        _refused(_op(outsider, _openCall(s)), no); // not the opener
        _refused(_op(outsider, _refundCall(s)), no);
        Sent memory wrong = s;
        bytes32 salt = s.salt;
        wrong.salt = keccak256("x");
        _refused(_op(opener, _openCall(wrong)), no); // wrong contents
        s.salt = salt;
        _refused(_op(opener, _exec(address(iou), 0, abi.encodeCall(iou.setApprovalForAll, (outsider, true)))), no);
        _refused(_op(opener, _exec(address(pay), 1, abi.encodeCall(pay.refund, (s.payer, tid, 1e6, s.seal)))), no);
        // One call only: nothing rides along.
        DovizirPaymaster.Call[] memory two = new DovizirPaymaster.Call[](2);
        two[0] = DovizirPaymaster.Call(address(pay), 0, abi.encodeCall(pay.refund, (s.payer, tid, 1e6, s.seal)));
        two[1] = two[0];
        _refused(_op(opener, _batch(two)), no);
        // Already settled.
        pay.open(s.payer, tid, 1e6, recipient1, s.salt);
        _refused(_op(opener, _openCall(s)), no);
        _refused(_op(opener, _refundCall(s)), no);
    }

    function test_tooLateToOpen_returnInstead() public {
        Sent memory s = _paid(memberA1);
        vm.warp(block.timestamp + 10 minutes);
        _refused(_op(opener, _openCall(s)), "Paymaster: not a member");
        _run(_op(opener, _refundCall(s)));
    }

    /// Three for the server, and three of the payer's own.
    function test_triesPerPaymentAndAccount() public {
        Sent memory s = _paid(memberA1);
        for (uint256 i; i < 3; ++i) _run(_op(opener, _openCall(s))); // the mock never executes
        _refused(_op(opener, _openCall(s)), "Sealed: step budget");
        _refused(_op(opener, _refundCall(s)), "Sealed: step budget");
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        vm.warp(block.timestamp + 10 minutes);
        for (uint256 i; i < 3; ++i) _run(_op(memberA1, _refundCall(s)));
        _refused(_op(memberA1, _refundCall(s)), "Sealed: step budget");
    }

    /// A payer cannot make its sarraf pay for more steps than 2 × its own ops.
    function test_dayBudgetPerPayer() public {
        for (uint256 i; i < 2 * OPS; ++i) _run(_op(opener, _openCall(_paid(memberA1))));
        _refused(_op(opener, _openCall(_paid(memberA1))), "Sealed: day budget");
    }

    /// Payer removed since: it can still take its money back, sponsored by the
    /// sarraf whose customer it was.
    function test_removedPayer_takesItBack() public {
        Sent memory s = _paid(memberA1);
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        _refused(_op(memberA1, _refundCall(s)), "Paymaster: not a member"); // not due
        vm.warp(block.timestamp + 10 minutes);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(memberA1, _refundCall(s)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "its last sarraf pays");
        assertEq(router.formerSealedOn(sarrafA, _today()), 1);
    }

    /// One that has joined another sarraf since: that one pays.
    function test_payerWhoMoved_isPaidByItsSarrafNow() public {
        _certify(sarrafB);
        Sent memory s = _paid(memberA1);
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        _addMember(sarrafB, memberA1);
        pm.depositFor{value: 1 ether}(sarrafB);
        uint256 a = pm.tankOf(sarrafA);
        uint256 b = pm.tankOf(sarrafB);
        uint256 cost = _run(_op(opener, _openCall(s)));
        assertEq(pm.tankOf(sarrafA), a);
        assertLe(pm.tankOf(sarrafB), b - cost);
        assertEq(router.formerSealedOn(sarrafB, _today()), 0, "its customer");
    }

    /// A sarraf pays for accounts that were its customers when they paid. Who
    /// holds its hawala, and was never its customer, pays its own network fee.
    function test_onlyCustomersStepsAreSponsored() public {
        _certify(sarrafB);
        address was = makeAddr("was a customer of B");
        _addMember(sarrafB, was);
        vm.prank(sarrafB);
        registry.removeMember(was);
        assertGt(registry.membershipEpochOf(was), 0);
        address[2] memory holders = [outsider, was];
        for (uint256 i; i < 2; ++i) {
            vm.prank(memberA1);
            iou.safeTransferFrom(memberA1, holders[i], tid, 2e6, "");
            Sent memory s = _paid(holders[i]);
            uint256 tank = pm.tankOf(sarrafA);
            uint256 fund = pm.maintainerFund();
            _refused(_op(opener, _openCall(s)), "Paymaster: not a member");
            _refused(_op(opener, _refundCall(s)), "Paymaster: not a member");
            vm.warp(block.timestamp + 10 minutes);
            _refused(_op(holders[i], _refundCall(s)), "Paymaster: not a member");
            assertEq(pm.tankOf(sarrafA), tank);
            assertEq(pm.maintainerFund(), fund);
            // The money is theirs again all the same, for whoever pays the gas.
            uint256 had = iou.balanceOf(holders[i], tid);
            vm.prank(recipient1);
            pay.refund(holders[i], tid, 1e6, s.seal);
            assertEq(iou.balanceOf(holders[i], tid), had + 1e6);
        }
        // With an empty tank too, and nobody else's budget is touched.
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        for (uint256 i; i < 2; ++i) _refused(_op(opener, _openCall(_paid(holders[i]))), "Paymaster: not a member");
        assertEq(router.maintainerSealedOn(_today()), 0);
        _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 1);
        assertEq(router.formerSealedOn(sarrafA, _today()), 0);
    }

    /// An account that is nobody's customer but has a tank pays from that.
    function test_payerWithItsOwnTank() public {
        vm.prank(memberA1);
        iou.safeTransferFrom(memberA1, outsider, tid, 2e6, "");
        Sent memory s = _paid(outsider);
        pm.depositFor{value: 0.5 ether}(outsider);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(opener, _openCall(s)));
        assertEq(pm.tankOf(sarrafA), tank);
        assertLe(pm.tankOf(outsider), 0.5 ether - cost);
    }

    /// `count` customers of sarrafA, each with 2 hawala.
    function _customers(uint256 count) internal returns (address[] memory who) {
        who = new address[](count);
        for (uint256 i; i < count; ++i) {
            who[i] = address(uint160(0xAA0000 + ++n));
            vm.prank(memberA1);
            iou.safeTransferFrom(memberA1, who[i], tid, 2e6, "");
            vm.prank(sarrafA);
            registry.addMember(who[i]);
        }
    }

    function _today() internal view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// Payments of a sarraf's customers: no daily limit for the sarraf. Those
    /// of former customers: 20 a day, and they take nothing from the others.
    function test_formerCustomers_haveTheirOwnDailyLimit() public {
        address[] memory who = _customers(25);
        Sent[] memory s = new Sent[](25);
        for (uint256 i; i < 25; ++i) s[i] = _paid(who[i]);
        for (uint256 i; i < 25; ++i) _run(_op(opener, _openCall(s[i])));
        assertEq(router.formerSealedOn(sarrafA, _today()), 0);

        for (uint256 i; i < 25; ++i) {
            vm.prank(sarrafA);
            registry.removeMember(who[i]);
        }
        vm.warp(block.timestamp + 10 minutes);
        for (uint256 i; i < 20; ++i) _run(_op(who[i], _refundCall(s[i])));
        _refused(_op(who[20], _refundCall(s[20])), "Sealed: sarraf budget");
        assertGt(pm.spendable(sarrafA), pm.maxCostPerOp(), "with money in the tank");
        assertEq(router.maintainerSealedOn(_today()), 0);

        _run(_op(opener, _openCall(_paid(memberA1)))); // a customer's goes on
        vm.warp(block.timestamp + 1 days);
        _run(_op(who[20], _refundCall(s[20])));
    }

    /// What a tank holds back for account security stays there: a step is an
    /// ordinary cost, and when only the held part is left the maintainer pays.
    function test_stepsLeaveTheSecurityReserve() public {
        uint256 held = pm.RESERVE_PER_MEMBER();
        pm.depositLocked{value: held + 0.0001 ether}(sarrafA);
        uint256 free = pm.withdrawable(sarrafA);
        uint256 fund = pm.maintainerFund();
        for (uint256 i; i < 4; ++i) _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(pm.lockedOf(sarrafA), held, "only what is above the reserve");
        assertLt(pm.withdrawable(sarrafA), free, "the rest from the sarraf's own");
        assertEq(pm.maintainerFund(), fund);

        vm.startPrank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        vm.stopPrank();
        assertEq(pm.tankOf(sarrafA), held);
        vm.warp(block.timestamp + 1 days);
        _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(pm.tankOf(sarrafA), held);
        assertEq(pm.lockedOf(sarrafA), held);
        assertLt(pm.maintainerFund(), fund, "the maintainer paid");
        // And the reserve does its work.
        _run(_op(memberA1, _exec(address(registry), 0, abi.encodeCall(registry.leave, (address(0))))));
        assertLt(pm.lockedOf(sarrafA), held);
    }

    /// An empty tank: the maintainer pays, a few a day per sarraf, and few in
    /// total however many empty sarrafs there are.
    function test_emptyTank_boundedForEachSarrafAndInTotal() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 fund = pm.maintainerFund();
        // The per-payer budget is smaller than the sarraf's: several payers.
        address[] memory who = _customers(20);
        for (uint256 i; i < 20; ++i) _run(_op(opener, _openCall(_paid(who[i]))));
        assertLt(pm.maintainerFund(), fund);
        assertEq(router.maintainerSealedOn(_today()), 20);
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 20);
        _refused(_op(opener, _openCall(_paid(memberA1))), "Sealed: maintainer budget");
        vm.warp(block.timestamp + 1 days);
        _run(_op(opener, _openCall(_paid(memberA1))));
    }

    /// Sealed payments and toman deals do not share a budget.
    function test_tomanSteps_haveTheirOwnBudget() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        address rep = memberA2;
        _addMember(sarrafA, rep);
        // memberA1 sells 100 hawala; rep has a deadline to report the toman sent.
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(100e6, rep, sarrafA);
        vm.prank(memberA1);
        iou.safeTransferFrom(memberA1, address(toman), tid, 100e6, abi.encode(uint8(1), sarrafA, uint256(0), l));
        uint256 id = toman.dealCount();

        address[] memory who = _customers(20);
        for (uint256 i; i < 20; ++i) _run(_op(opener, _openCall(_paid(who[i]))));
        _refused(_op(opener, _openCall(_paid(memberA1))), "Sealed: maintainer budget");
        assertEq(router.maintainerStepsOn(sarrafA, _today()), 0);
        bytes memory sent = abi.encodeCall(toman.markSent, (id, 0, keccak256("receipt"), bytes32(0)));
        _run(_op(rep, _exec(address(toman), 0, sent)));
        assertEq(router.maintainerStepsOn(sarrafA, _today()), 1);
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 20);
    }

    /// `k` payments of 0.000001 hawala each to seals nobody will open.
    function _small(address who, uint256 k) internal returns (bytes[] memory calls) {
        calls = new bytes[](k);
        for (uint256 i; i < k; ++i) {
            bytes32 seal = keccak256(abi.encode("small", ++n));
            vm.prank(who);
            iou.safeTransferFrom(who, address(pay), tid, 1, abi.encode(seal));
            calls[i] = _exec(address(pay), 0, abi.encodeCall(pay.refund, (who, tid, 1, seal)));
        }
    }

    function _quit(address who) internal {
        vm.prank(who);
        registry.leave(address(0));
    }

    /// Three steps a day for each customer who left; the rest of the sarraf's
    /// twenty is for the others.
    function test_formerCustomer_hasThreeStepsADay() public {
        address other = _customers(1)[0];
        Sent memory s = _paid(other);
        bytes[] memory calls = _small(memberA1, 9);
        _run(_op(opener, _openCall(_paid(memberA1)))); // as a customer: not one of the three
        _quit(other);
        _quit(memberA1);
        vm.warp(block.timestamp + 10 minutes);
        for (uint256 day; day < 3; ++day) {
            for (uint256 i; i < 3; ++i) _run(_op(memberA1, calls[day * 3 + i]));
            _refused(_op(memberA1, calls[(day * 3 + 3) % 9]), "Sealed: former customer budget");
            _refused(_op(opener, calls[(day * 3 + 3) % 9]), "Sealed: former customer budget"); // whoever takes them
            assertEq(router.formerStepsOn(memberA1, _today()), 3);
            assertEq(router.formerSealedOn(sarrafA, _today()), 3);
            if (day < 2) vm.warp(block.timestamp + 1 days);
        }
        _run(_op(other, _refundCall(s)));
    }

    /// When the tank covers no step: former customers and customers do not
    /// share a budget either.
    function test_emptyTank_formerCustomersAreCountedApart() public {
        address[] memory who = _customers(21);
        Sent[] memory s = new Sent[](21);
        for (uint256 i; i < 21; ++i) {
            s[i] = _paid(who[i]);
            _quit(who[i]);
        }
        uint256 out = pm.tankOf(sarrafA) - pm.maxCostPerOp() + 1;
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), out);
        uint256 tank = pm.tankOf(sarrafA);
        vm.warp(block.timestamp + 10 minutes);
        for (uint256 i; i < 20; ++i) _run(_op(who[i], _refundCall(s[i])));
        _refused(_op(who[20], _refundCall(s[20])), "Sealed: sarraf budget");
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 0);
        _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 1);
        assertEq(router.maintainerSealedOn(_today()), 21, "all of them in the total");
        assertEq(pm.tankOf(sarrafA), tank);
    }

    /// A sarraf that pays, also while it is another's customer: its own tank,
    /// and its own budget when that is empty.
    function test_certifiedSarraf_paysForItselfAsACustomerToo() public {
        _certify(sarrafB);
        address customer = makeAddr("customer of B");
        _addMember(sarrafB, customer);
        uint256 idB = _id(sarrafB);
        vm.prank(sarrafB);
        registry.addMember(sarrafA);
        vm.prank(sarrafB);
        pool.issue(customer, 10e6);
        vm.prank(customer);
        iou.safeTransferFrom(customer, sarrafA, idB, 10e6, "");
        bytes[2] memory opening;
        for (uint256 i; i < 2; ++i) {
            bytes32 salt = bytes32(++n);
            bytes32 seal = pay.sealOf(sarrafA, idB, 5e6, recipient1, salt);
            vm.prank(sarrafA);
            iou.safeTransferFrom(sarrafA, address(pay), idB, 5e6, abi.encode(seal));
            opening[i] = _exec(address(pay), 0, abi.encodeCall(pay.open, (sarrafA, idB, 5e6, recipient1, salt)));
        }
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(opener, opening[0]));
        assertLe(pm.tankOf(sarrafA), tank - cost);
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        _run(_op(opener, opening[1]));
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 1);
        assertEq(router.uncoveredSealedOn(sarrafB, _today()), 0);
    }

    /// An account with a tank of its own pays from that, customer or not.
    function test_ownTank_comesBeforeTheSarrafs() public {
        pm.depositFor{value: 0.5 ether}(memberA1);
        Sent memory s = _paid(memberA1);
        Sent memory later = _paid(memberA1);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(opener, _openCall(s)));
        assertLe(pm.tankOf(memberA1), 0.5 ether - cost);
        _quit(memberA1);
        cost = _run(_op(opener, _openCall(later)));
        assertEq(pm.tankOf(sarrafA), tank);
        assertEq(router.formerSealedOn(sarrafA, _today()), 0);
        // Once it does not cover a step: whose customer the payer was.
        uint256 left = pm.tankOf(memberA1);
        vm.prank(memberA1);
        pm.withdraw(payable(memberA1), left);
        _run(_op(opener, _openCall(later)));
        assertLt(pm.tankOf(sarrafA), tank);
        assertEq(router.formerSealedOn(sarrafA, _today()), 1);
    }

    /// The opener with CELO in a tank of its own: that pays until its ops of
    /// the day are used up, and then the payers' sarrafs do as always.
    function test_openerWithATank_goesOnAfterItsDailyOps() public {
        pm.depositFor{value: 0.1 ether}(opener);
        uint256 tank = pm.tankOf(sarrafA);
        address[] memory who = _customers(4);
        for (uint256 i; i < SARRAF_OPS; ++i) _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(pm.tankOf(sarrafA), tank);
        for (uint256 i; i < 4; ++i) {
            (, uint256 vd) = _validate(_op(opener, _openCall(_paid(who[i]))));
            assertEq(vd >> 208, 0, "at once");
        }
        assertLt(pm.tankOf(sarrafA), tank);
        // Nothing but its steps: an ordinary op of the same account waits for tomorrow.
        (, uint256 wait) = _validate(_op(opener, _exec(address(iou), 0, abi.encodeCall(iou.setApprovalForAll, (address(pay), false)))));
        assertGt(wait >> 208, block.timestamp);
    }

    /// Sarrafs that were never certified share one daily budget of what the
    /// maintainer pays, for customers and for former ones. A tank that covers
    /// the step is that sarraf's alone.
    function test_neverCertifiedSarrafs_shareOneBudget() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        address[] memory who = _customers(24);
        Sent[] memory s = new Sent[](24);
        for (uint256 i; i < 24; ++i) {
            address fresh = address(uint160(0xBB0000 + i));
            vm.mockCall(address(registry), abi.encodeCall(registry.sarrafOf, (who[i])), abi.encode(fresh));
            s[i] = _paid(who[i]);
        }
        for (uint256 i; i < 20; ++i) _run(_op(opener, _openCall(s[i])));
        assertEq(router.uncoveredSealedOn(router.NEW_SARRAFS(), _today()), 20);
        _refused(_op(opener, _openCall(s[20])), "Sealed: maintainer budget");
        assertEq(router.maintainerSealedOn(_today()), 20);
        // Left since: the other budget, shared as well.
        vm.mockCall(address(registry), abi.encodeCall(registry.sarrafOf, (who[21])), abi.encode(address(0)));
        _run(_op(opener, _openCall(s[21])));
        assertEq(router.formerSealedOn(router.NEW_SARRAFS(), _today()), 1);
        // One with a tank, and one that has been certified: not in it.
        pm.depositFor{value: 1 ether}(address(uint160(0xBB0000 + 22)));
        _run(_op(opener, _openCall(s[22])));
        _run(_op(opener, _openCall(_paid(memberA1))));
        assertEq(router.uncoveredSealedOn(sarrafA, _today()), 1);
        assertEq(router.maintainerSealedOn(_today()), 22);
    }

    function test_maintainerTotal() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        Sent memory s = _paid(memberA1);
        uint256 day = _today();
        // maintainerSealedOn[day] as if other empty sarrafs had used it up.
        stdstore.target(address(router)).sig("maintainerSealedOn(uint256)").with_key(day).checked_write(
            router.MAINTAINER_SEALED_PER_DAY()
        );
        _refused(_op(opener, _openCall(s)), "Sealed: maintainer budget");
    }

    function test_wiring_once() public {
        vm.expectRevert("Router: not allowed");
        router.initSealedPay(address(1));
        StepRouter fresh = new StepRouter(address(1), address(2));
        vm.prank(outsider);
        vm.expectRevert("Router: not allowed");
        fresh.initSealedPay(address(pay));
    }

    using stdStorage for StdStorage;
}

import {stdStorage, StdStorage} from "forge-std/Test.sol";
