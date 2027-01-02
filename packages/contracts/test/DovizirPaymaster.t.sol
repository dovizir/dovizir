// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// Policy unit tests: the EntryPoint is a money-only mock. The fork test runs
/// the real EntryPoint v0.6 + a real Coinbase account end to end; the tanks are
/// in PaymasterTank.t.sol.
contract DovizirPaymasterTest is PaymasterBase {
    function _vd(UserOperation memory op) internal returns (uint256 vd) {
        (, vd) = _validate(op);
        assertEq(uint48(vd >> 160), block.timestamp + 10 minutes, "ends when the op says");
        vd &= ~(uint256(type(uint48).max) << 160);
    }

    function _pin(address sender) internal {
        (bytes memory ctx,) = _validate(_op(sender, _exec(address(iou))));
        ep.settle(pm, 0, _op(sender, _exec(address(iou))), ctx, GAS_USED);
    }

    function test_member_callingProtocol_isSponsored() public {
        assertEq(_vd(_op(memberA1, _exec(address(iou)))), 0);
    }

    function test_certifiedSarraf_isSponsored_andMayTouchUsdt() public {
        assertEq(_vd(_op(sarrafA, _exec(address(pool)))), 0);
        assertEq(_vd(_op(sarrafA, _exec(address(usdt)))), 0);
    }

    function test_member_cannotUseUsJustToMoveUsdt() public {
        _refused(_op(memberA1, _exec(address(usdt))), "Paymaster: target not allowed");
    }

    function test_selfCall_withoutOwnerManagementData_refused() public {
        _refused(_op(memberA1, _exec(memberA1)), "Paymaster: target not allowed");
    }

    function test_stranger_notSponsored() public {
        _refused(_op(outsider, _exec(address(iou))), "Paymaster: not a member");
    }

    function test_arbitraryTarget_notSponsored() public {
        _refused(_op(memberA1, _exec(attacker)), "Paymaster: target not allowed");
    }

    function test_valueTransfer_notSponsored() public {
        _refused(_op(memberA1, _exec(address(iou), 1, "")), "Paymaster: value transfer");
    }

    function test_batch_everyCallChecked() public {
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(address(iou), 0, "");
        calls[1] = DovizirPaymaster.Call(attacker, 0, "");
        bytes memory cd = abi.encodeWithSelector(bytes4(0x34fcd5be), calls);
        _refused(_op(memberA1, cd), "Paymaster: target not allowed");

        calls[1] = DovizirPaymaster.Call(handles, 0, "");
        assertEq(_vd(_op(memberA1, abi.encodeWithSelector(bytes4(0x34fcd5be), calls))), 0);
    }

    function test_otherAccountEntrypoints_rejected() public {
        // e.g. executeWithoutChainIdValidation — cross-chain owner replay surface
        bytes memory cd = abi.encodeWithSelector(bytes4(keccak256("executeWithoutChainIdValidation(bytes[])")), new bytes[](0));
        _refused(_op(memberA1, cd), "Paymaster: unsupported call");
    }

    function test_firstUse_onlyThroughCoinbaseFactory() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou)));
        op.initCode = abi.encodePacked(attacker, hex"1234");
        _refused(op, "Paymaster: unknown factory");
        op.initCode = abi.encodePacked(factory, hex"1234");
        assertEq(_vd(op), 0);
    }

    function test_maxCost_ceiling() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou)));
        op.preVerificationGas = 400_000;
        op.callGasLimit = 1_000_000;
        op.verificationGasLimit = 1_500_000;
        op.maxFeePerGas = 2 gwei; // 11.8M gwei of prefund > 0.01 ether
        vm.deal(address(this), 100 ether);
        pm.depositFor{value: 1 ether}(sarrafA);
        _refused(op, "Paymaster: too expensive");
    }

    function test_onlyEntryPoint() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not entrypoint"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(iou))), bytes32(0), 1);
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not entrypoint"));
        pm.postOp(0, "", 1);
    }

    /// Review P1: v0.6 validates a whole bundle before any postOp, so the
    /// quota is reserved IN VALIDATION. With no postOp at all in between, the
    /// sender gets OPS ops now, OPS more deferred to tomorrow, then refusal.
    function test_quota_holdsWithinOneBundle_noPostOpInBetween() public {
        uint256 day = vm.getBlockTimestamp() / 1 days;
        for (uint256 i; i < OPS; ++i) {
            assertEq(_vd(_op(memberA1, _exec(address(iou)))), 0, "today's budget");
        }
        for (uint256 i; i < OPS; ++i) {
            uint256 vd = _vd(_op(memberA1, _exec(address(iou))));
            assertGt(vd >> 208, 0, "deferred: validAfter set");
            assertEq(uint160(vd), 0, "not a signature failure");
        }
        _refused(_op(memberA1, _exec(address(iou))), "Paymaster: daily quota");
        day; // (validAfter is next midnight of the budget day; see rollover test)
    }

    function test_quota_rollsOver_tomorrowsReservationsBecomeToday() public {
        uint256 t0 = vm.getBlockTimestamp();
        uint256 day = t0 / 1 days;
        _pin(memberA1); // pin the budget day = today
        for (uint256 i; i < OPS; ++i) _vd(_op(memberA1, _exec(address(iou))));
        uint256 vd = _vd(_op(memberA1, _exec(address(iou))));
        assertEq(vd >> 208, (day + 1) * 1 days, "validAfter = next midnight");

        vm.warp((day + 1) * 1 days + 5);
        // the deferred op lands: any settle of this sender rolls the day
        (bytes memory ctx,) = _validate(_op(memberA1, _exec(address(iou))));
        ep.settle(pm, 0, _op(memberA1, _exec(address(iou))), ctx, GAS_USED);
        (uint64 d, uint64 c, uint64 a) = pm.usageOf(memberA1);
        assertEq(d, day + 1);
        assertEq(c, 2, "yesterday's ahead-reservations now count today");
        assertEq(a, 0);
    }

    /// Review P1 (Sybil): many members of one sarraf share its budget.
    function test_sarrafBudget_boundsAllItsMembers() public {
        for (uint256 i; i < 4; ++i) {
            address m = address(uint160(0x5000 + i));
            _addMember(sarrafA, m);
            for (uint256 j; j < OPS; ++j) {
                try ep.validate(pm, _op(m, _exec(address(iou)))) {} catch {}
            }
        }
        (, uint64 c, uint64 a) = pm.sarrafUsageOf(sarrafA);
        assertEq(c, SARRAF_OPS, "today's sarraf budget saturates");
        assertEq(a, 4 * OPS - SARRAF_OPS, "the rest is deferred, not sponsored now");
    }

    function test_sarrafDesk_isNotThrottledByTheCustomerQuota() public {
        for (uint256 i; i < OPS + 2; ++i) {
            assertEq(_vd(_op(sarrafA, _exec(address(pool)))), 0, "desk ops within sarraf budget");
        }
        (, uint64 c,) = pm.usageOf(sarrafA);
        assertEq(c, 0, "desk ops never touch the per-customer counter");
    }

    /// Review P1: fee extraction is bounded by caps on every gas/fee field.
    function test_gasAndFeeCaps() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou)));
        op.preVerificationGas = 400_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou)));
        op.verificationGasLimit = 1_500_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou)));
        op.callGasLimit = 1_000_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou)));
        op.maxFeePerGas = 2 gwei + 1;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou)));
        op.maxPriorityFeePerGas = 0.01 gwei + 1;
        _expectGasCap(op);
    }

    function _expectGasCap(UserOperation memory op) internal {
        _refused(op, "Paymaster: gas over cap");
    }

    /// Review P2: a self-call may only manage owners — a nested execute to an
    /// arbitrary target is refused.
    function test_selfCall_nestedExecute_refused() public {
        bytes memory nested = abi.encodeWithSelector(bytes4(0xb61d27f6), attacker, 0, bytes(""));
        bytes memory cd = abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, nested);
        _refused(_op(memberA1, cd), "Paymaster: target not allowed");
    }

    function test_selfCall_addSecondDevice_allowed() public {
        bytes memory add = abi.encodeWithSelector(bytes4(0x29565e3b), bytes32(uint256(1)), bytes32(uint256(2)));
        bytes memory cd = abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, add);
        assertEq(_vd(_op(memberA1, cd)), 0);
    }

    /// Review R1: the recovery veto is sponsored even after the sarraf removed
    /// the member, and even with the daily quota spent.
    function test_recoveryCancel_alwaysSponsored_evenIfRemovedFromMembership() public {
        address acct = makeAddr("victimAccount");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        vm.prank(sarrafA);
        registry.removeMember(acct);

        bytes memory cancel = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0,
            abi.encodeCall(RecoveryModule.cancel, (acct)));
        // its own small veto budget, per request (audit A1), then refused
        for (uint256 i; i < pm.CANCELS_PER_REQUEST(); ++i) assertEq(_vd(_op(acct, cancel)), 0, "veto sponsored");
        _refused(_op(acct, cancel), "Paymaster: veto budget");
    }

    /// Review F1: the veto exemption carries a tight call-gas cap.
    function test_recoveryCancel_callGasCapped() public {
        address acct = makeAddr("victimAccount3");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        UserOperation memory op = _op(acct, abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0,
            abi.encodeCall(RecoveryModule.cancel, (acct))));
        op.callGasLimit = pm.CANCEL_CALL_GAS() + 1;
        _refused(op, "Paymaster: gas over cap");
    }

    /// Review F2: no sponsored address owners.
    function test_selfCall_addOwnerAddress_refused() public {
        bytes memory add = abi.encodeWithSelector(bytes4(0x0f0f3f24), attacker);
        _refused(_op(memberA1, abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, add)),
            "Paymaster: target not allowed");
    }

    function test_recoveryCancel_withoutPendingRequest_isNotFree() public {
        address acct = makeAddr("noRequest");
        bytes memory cancel = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0,
            abi.encodeCall(RecoveryModule.cancel, (acct)));
        _refused(_op(acct, cancel), "Paymaster: not a member");
    }

    function test_recoveryCancel_forSomeoneElse_isNotFree() public {
        address acct = makeAddr("victimAccount2");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        // outsider tries to ride the exemption cancelling acct's request
        bytes memory cancel = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0,
            abi.encodeCall(RecoveryModule.cancel, (acct)));
        _refused(_op(outsider, cancel), "Paymaster: not a member");
    }

    function test_funding_onlyOwnerWithdraws() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not owner"));
        pm.withdrawTo(payable(attacker), 1);
    }
}
