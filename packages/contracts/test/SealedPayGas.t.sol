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
    StepRouter internal router;
    address internal opener = makeAddr("opener");
    uint256 internal tid;
    uint256 internal n;

    function setUp() public override {
        super.setUp();
        ShopEscrow shop = new ShopEscrow(
            IShopIou(address(iou)), IShopMembers(address(registry)), IShopSarrafs(address(sarrafRegistry)), maintainer
        );
        TomanEscrow toman = new TomanEscrow(
            ITomanIou(address(iou)), ITomanMembers(address(registry)), ITomanSarrafs(address(sarrafRegistry))
        );
        pay = new SealedPay(
            ISealedIou(address(iou)), ISealedMembers(address(registry)), ISealedSarrafs(address(sarrafRegistry)),
            maintainer, opener
        );
        router = new StepRouter(address(shop), address(toman));
        address[] memory t = new address[](3);
        t[0] = address(iou);
        t[1] = address(registry);
        t[2] = address(pay);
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
        assertEq(router.maintainerSealedOn(block.timestamp / 1 days), 0);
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

    function test_triesPerPayment() public {
        Sent memory s = _paid(memberA1);
        for (uint256 i; i < 3; ++i) _run(_op(opener, _openCall(s))); // the mock never executes
        _refused(_op(opener, _openCall(s)), "Sealed: step budget");
    }

    /// A payer cannot make its sarraf pay for more steps than 2 × its own ops.
    function test_dayBudgetPerPayer() public {
        for (uint256 i; i < 2 * OPS; ++i) _run(_op(opener, _openCall(_paid(memberA1))));
        _refused(_op(opener, _openCall(_paid(memberA1))), "Sealed: day budget");
    }

    /// Payer removed since: it can still take its money back, sponsored.
    function test_removedPayer_takesItBack() public {
        Sent memory s = _paid(memberA1);
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        _refused(_op(memberA1, _refundCall(s)), "Paymaster: not a member"); // not due
        vm.warp(block.timestamp + 10 minutes);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 cost = _run(_op(memberA1, _refundCall(s)));
        assertLe(pm.tankOf(sarrafA), tank - cost, "the hawala's sarraf pays");
    }

    /// An empty tank: the maintainer pays, a few a day per sarraf, and few in
    /// total however many empty sarrafs there are.
    function test_emptyTank_boundedForEachSarrafAndInTotal() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        uint256 day = block.timestamp / 1 days;
        uint256 fund = pm.maintainerFund();
        // The per-payer budget is smaller than the sarraf's: several payers.
        for (uint256 i; i < 20; ++i) {
            address who = address(uint160(0xAA0000 + i));
            vm.prank(memberA1);
            iou.safeTransferFrom(memberA1, who, tid, 2e6, "");
            vm.prank(sarrafA);
            registry.addMember(who);
            _run(_op(opener, _openCall(_paid(who))));
        }
        assertLt(pm.maintainerFund(), fund);
        assertEq(router.maintainerSealedOn(day), 20);
        _refused(_op(opener, _openCall(_paid(memberA1))), "Sealed: maintainer budget");
        vm.warp(block.timestamp + 1 days);
        _run(_op(opener, _openCall(_paid(memberA1))));
    }

    function test_maintainerTotal() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(sarrafA), type(uint256).max);
        Sent memory s = _paid(memberA1);
        uint256 day = block.timestamp / 1 days;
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
