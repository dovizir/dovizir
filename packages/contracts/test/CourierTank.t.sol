// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase} from "./CourierBase.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {MockTankSwap} from "../script/mocks/MockTankSwap.sol";

/// Who pays for a courier op, and what it can cost: the tank of the SENDER (the
/// note's payee, or the payer cancelling), that is its sarraf's tank, never the
/// payer's sarraf and never the maintainer.
contract CourierTankTest is CourierBase {
    bytes4 constant EXECUTE = 0xb61d27f6;
    bytes4 constant EXECUTE_BATCH = 0x34fcd5be;
    uint256 constant PRICE = 0.1 gwei;

    MockEntryPoint internal ep;
    address internal sarrafB = makeAddr("sarrafB");
    address internal payeeB = makeAddr("payeeB"); // member of sarrafB

    function setUp() public override {
        super.setUp();
        vm.fee(PRICE);
        ep = MockEntryPoint(v.entryPoint);
        pm.deposit{value: 1 ether}(); // the maintainer's own balance

        usdt.mint(sarrafB, 100_000e6);
        vm.startPrank(sarrafB);
        usdt.approve(address(v.pool), type(uint256).max);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        vm.startPrank(sarrafB);
        v.sarrafRegistry.evaluate();
        v.memberRegistry.addMember(payeeB);
        vm.stopPrank();
        pm.depositFor{value: 1 ether}(sarrafB);
    }

    function _op(address sender, bytes memory callData) internal pure returns (UserOperation memory op) {
        op.sender = sender;
        op.callData = callData;
        op.callGasLimit = 600_000;
        op.verificationGasLimit = 200_000;
        op.preVerificationGas = 50_000;
        op.maxFeePerGas = PRICE;
    }

    function _relayData(address to, bytes32 nonce) internal view returns (bytes memory) {
        CourierRelay.Authorization memory a = _auth(payer, to, 1e6, nonce);
        return abi.encodeCall(CourierRelay.relay, (a, _sign(payerPk, a)));
    }

    function _relayOp(address to, bytes32 nonce) internal view returns (UserOperation memory) {
        return _op(to, abi.encodeWithSelector(EXECUTE, address(relay), 0, _relayData(to, nonce)));
    }

    function _cancelOp(address sender) internal view returns (UserOperation memory) {
        return _op(
            sender,
            abi.encodeWithSelector(
                EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.cancelAuthorization, (bytes32("n")))
            )
        );
    }

    function _refused(UserOperation memory op, string memory why) internal {
        vm.expectRevert(bytes(why));
        ep.validate(pm, op);
    }

    function _run(UserOperation memory op) internal returns (uint256) {
        (bytes memory ctx,) = ep.validate(pm, op);
        return ep.settle(pm, 0, op, ctx, 500_000);
    }

    function _empty(address desk) internal {
        uint256 all = pm.tankOf(desk);
        vm.prank(desk);
        pm.withdraw(payable(makeAddr("out")), all);
    }

    function test_relay_isPaidByThePayeesSarrafTank() public {
        uint256 a = pm.tankOf(sarraf);
        uint256 b = pm.tankOf(sarrafB);
        uint256 fund = pm.maintainerFund();

        // The payer is sarraf's member, the payee sarrafB's: sarrafB pays.
        uint256 charged = _run(_relayOp(payeeB, "x"));
        assertGt(charged, 0);
        assertApproxEqAbs(b - pm.tankOf(sarrafB), charged, 20_000 * PRICE, "payee's tank paid the op");
        assertGe(b - pm.tankOf(sarrafB), charged, "never under-charged");
        assertEq(pm.tankOf(sarraf), a, "the payer's sarraf pays nothing");
        assertEq(pm.maintainerFund(), fund, "the maintainer pays nothing");

        // Same sarraf on both sides.
        charged = _run(_relayOp(payee, "y"));
        assertGe(a - pm.tankOf(sarraf), charged);
        assertEq(pm.maintainerFund(), fund);
    }

    function test_cancel_isPaidByThePayersSarrafTank() public {
        uint256 a = pm.tankOf(sarraf);
        uint256 fund = pm.maintainerFund();
        _run(_cancelOp(payer));
        assertLt(pm.tankOf(sarraf), a);
        assertEq(pm.maintainerFund(), fund);
    }

    function test_emptyTank_neverFallsBackToTheMaintainer() public {
        _empty(sarraf);
        uint256 fund = pm.maintainerFund();
        _refused(_relayOp(payee, "x"), "Paymaster: tank empty");
        _refused(_cancelOp(payer), "Paymaster: tank empty");

        // Not even next to a call the maintainer would pay for alone.
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(
            address(v.memberRegistry), 0, abi.encodeWithSignature("leave(address)", sarraf)
        );
        calls[1] = DovizirPaymaster.Call(address(relay), 0, _relayData(payee, "z"));
        _refused(_op(payee, abi.encodeWithSelector(EXECUTE_BATCH, calls)), "Paymaster: tank empty");
        assertEq(pm.maintainerFund(), fund);
    }

    function test_removedMember_cannotCourierAtAnyonesCost() public {
        UserOperation memory op = _relayOp(payee, "x");
        vm.prank(sarraf);
        v.memberRegistry.removeMember(payee);
        uint256 a = pm.tankOf(sarraf);
        uint256 fund = pm.maintainerFund();
        _refused(op, "Paymaster: not a member");
        assertEq(pm.tankOf(sarraf), a);
        assertEq(pm.maintainerFund(), fund);
    }

    /// A relay that reverts in execution still costs gas, so this is the drain:
    /// one payee gets at most today's quota plus tomorrow's (plus the one op
    /// that rolls a stale day, as for every sponsored call), each op at most
    /// its own reservation, all from its own sarraf's tank.
    function test_doomedRelays_areBoundedByTheQuota() public {
        uint256 fund = pm.maintainerFund();
        uint256 b = pm.tankOf(sarrafB);
        uint256 start = pm.tankOf(sarraf);
        uint256 quota = pm.opsPerDay();
        uint256 each = ep.prefund(_relayOp(payee, "p"));
        uint256 accepted;
        for (uint256 i; i < 3 * quota; ++i) {
            UserOperation memory op = _relayOp(payee, keccak256(abi.encode(i)));
            try ep.validate(pm, op) returns (bytes memory ctx, uint256) {
                ep.settle(pm, 1, op, ctx, 850_000); // opReverted: charged all the same
                ++accepted;
            } catch {
                break;
            }
        }
        assertLe(accepted, 2 * quota + 1);
        assertLe(start - pm.tankOf(sarraf), accepted * each);
        assertEq(pm.tankOf(sarrafB), b);
        assertEq(pm.maintainerFund(), fund);
        _refused(_relayOp(payee, "after"), "Paymaster: daily quota");
    }

    function test_relayCannotRideTheTopUpPath() public {
        UserOperation memory op = _relayOp(payee, "x");
        op.verificationGasLimit = 600_000;
        op.callGasLimit = 100_000;
        op.paymasterAndData = abi.encodePacked(
            address(pm), abi.encode(DovizirPaymaster.Fuel(5e6, 1 ether, type(uint256).max, bytes32("f"), hex"00"))
        );
        _refused(op, "Paymaster: top-up takes no calls");
    }

    /// The dev chains' swap holds coin to sell: taking a tank back must be paid
    /// for the tank only, not for that stock.
    function test_takeItAllBack_onTheTestSwap_paysForTheTankOnly() public {
        MockTankSwap swap = MockTankSwap(payable(pm.topUpSwap()));
        vm.deal(address(this), 2_000 ether);
        swap.stock{value: 1_000 ether}();
        uint256 had = usdt.balanceOf(sarraf);
        uint256 all = pm.tankOf(sarraf);
        vm.startPrank(sarraf);
        pm.withdraw(payable(address(swap)), type(uint256).max);
        swap.sellCelo(0, sarraf);
        vm.stopPrank();
        assertEq(usdt.balanceOf(sarraf) - had, swap.quoteCeloToUsdt(all));
        assertEq(swap.stocked(), address(swap).balance);
    }

    function test_courierStack_hasTheTestSwapWired() public view {
        assertTrue(pm.topUpSwap() != address(0));
        assertTrue(v.paymaster.topUpSwap() != address(0));
        assertEq(v.tankSwap, v.paymaster.topUpSwap());
    }
}
