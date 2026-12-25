// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {DovizirPaymaster, UserOperation, IEntryPointV06, IMembership, ICertification, IRecoveryRequests} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// Policy unit tests: the EntryPoint is impersonated. The fork test runs the
/// real EntryPoint v0.6 + a real Coinbase account end to end.
contract DovizirPaymasterTest is ArmBase {
    DovizirPaymaster internal pm;
    RecoveryModule internal rec;
    address internal ep = makeAddr("entrypoint");
    address internal maintainer = makeAddr("maintainer");
    address internal factory = makeAddr("cbFactory");
    address internal handles = makeAddr("handles");
    uint256 constant OPS = 3;
    uint256 constant SARRAF_OPS = 10;
    uint256 constant MAXCOST = 0.001 ether;

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry);
        address[] memory targets = new address[](4);
        targets[0] = address(iou);
        targets[1] = address(pool);
        targets[2] = handles;
        targets[3] = address(rec);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(ep),
                owner: maintainer,
                accountFactory: factory,
                members: IMembership(address(registry)),
                sarrafs: ICertification(address(sarrafRegistry)),
                recovery: IRecoveryRequests(address(rec)),
                usdt: address(usdt),
                opsPerDay: OPS,
                sarrafOpsPerDay: SARRAF_OPS,
                maxCostPerOp: MAXCOST,
                maxPreVerificationGas: 400_000,
                maxVerificationGasLimit: 1_500_000,
                maxCallGasLimit: 1_000_000,
                maxFeePerGas: 0.5 gwei,
                maxPriorityFeePerGas: 0.01 gwei,
                courier: address(0)
            }),
            targets
        );
        _certify(sarrafA);
        _addMember(sarrafA, memberA1);
    }

    function _op(address sender, bytes memory callData) internal pure returns (UserOperation memory op) {
        op.sender = sender;
        op.callData = callData;
    }

    function _exec(address target, uint256 value) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(bytes4(0xb61d27f6), target, value, bytes(""));
    }

    function _validate(UserOperation memory op) internal returns (uint256 vd) {
        vm.prank(ep);
        (, vd) = pm.validatePaymasterUserOp(op, bytes32(0), MAXCOST);
    }

    function test_member_callingProtocol_isSponsored() public {
        assertEq(_validate(_op(memberA1, _exec(address(iou), 0))), 0);
    }

    function test_certifiedSarraf_isSponsored_andMayTouchUsdt() public {
        assertEq(_validate(_op(sarrafA, _exec(address(pool), 0))), 0);
        assertEq(_validate(_op(sarrafA, _exec(address(usdt), 0))), 0);
    }

    function test_member_cannotUseUsJustToMoveUsdt() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(usdt), 0)), bytes32(0), MAXCOST);
    }

    function test_selfCall_withoutOwnerManagementData_refused() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(memberA1, 0)), bytes32(0), MAXCOST);
    }

    function test_stranger_notSponsored() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: not a member"));
        pm.validatePaymasterUserOp(_op(outsider, _exec(address(iou), 0)), bytes32(0), MAXCOST);
    }

    function test_arbitraryTarget_notSponsored() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(attacker, 0)), bytes32(0), MAXCOST);
    }

    function test_valueTransfer_notSponsored() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: value transfer"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(iou), 1)), bytes32(0), MAXCOST);
    }

    function test_batch_everyCallChecked() public {
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(address(iou), 0, "");
        calls[1] = DovizirPaymaster.Call(attacker, 0, "");
        bytes memory cd = abi.encodeWithSelector(bytes4(0x34fcd5be), calls);
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, cd), bytes32(0), MAXCOST);

        calls[1] = DovizirPaymaster.Call(handles, 0, "");
        assertEq(_validate(_op(memberA1, abi.encodeWithSelector(bytes4(0x34fcd5be), calls))), 0);
    }

    function test_otherAccountEntrypoints_rejected() public {
        // e.g. executeWithoutChainIdValidation — cross-chain owner replay surface
        bytes memory cd = abi.encodeWithSelector(bytes4(keccak256("executeWithoutChainIdValidation(bytes[])")), new bytes[](0));
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: unsupported call"));
        pm.validatePaymasterUserOp(_op(memberA1, cd), bytes32(0), MAXCOST);
    }

    function test_firstUse_onlyThroughCoinbaseFactory() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou), 0));
        op.initCode = abi.encodePacked(attacker, hex"1234");
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: unknown factory"));
        pm.validatePaymasterUserOp(op, bytes32(0), MAXCOST);
        op.initCode = abi.encodePacked(factory, hex"1234");
        assertEq(_validate(op), 0);
    }

    function test_maxCost_ceiling() public {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: too expensive"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(iou), 0)), bytes32(0), MAXCOST + 1);
    }

    function test_onlyEntryPoint() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not entrypoint"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(iou), 0)), bytes32(0), MAXCOST);
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not entrypoint"));
        pm.postOp(0, abi.encode(memberA1), 1);
    }

    /// Review P1: v0.6 validates a whole bundle before any postOp, so the
    /// quota is reserved IN VALIDATION. With no postOp at all in between, the
    /// sender gets OPS ops now, OPS more deferred to tomorrow, then refusal.
    function test_quota_holdsWithinOneBundle_noPostOpInBetween() public {
        uint256 day = vm.getBlockTimestamp() / 1 days;
        for (uint256 i; i < OPS; ++i) {
            assertEq(_validate(_op(memberA1, _exec(address(iou), 0))), 0, "today's budget");
        }
        for (uint256 i; i < OPS; ++i) {
            uint256 vd = _validate(_op(memberA1, _exec(address(iou), 0)));
            assertGt(vd >> 208, 0, "deferred: validAfter set");
            assertEq(uint160(vd), 0, "not a signature failure");
        }
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: daily quota"));
        pm.validatePaymasterUserOp(_op(memberA1, _exec(address(iou), 0)), bytes32(0), MAXCOST);
        day; // (validAfter is next midnight of the budget day; see rollover test)
    }

    function test_quota_rollsOver_tomorrowsReservationsBecomeToday() public {
        uint256 t0 = vm.getBlockTimestamp();
        uint256 day = t0 / 1 days;
        vm.prank(ep);
        pm.postOp(0, abi.encode(memberA1, sarrafA), 1); // pin the budget day = today
        for (uint256 i; i < OPS; ++i) _validate(_op(memberA1, _exec(address(iou), 0)));
        uint256 vd = _validate(_op(memberA1, _exec(address(iou), 0)));
        assertEq(vd >> 208, (day + 1) * 1 days, "validAfter = next midnight");

        vm.warp((day + 1) * 1 days + 5);
        vm.prank(ep);
        pm.postOp(0, abi.encode(memberA1, sarrafA), 1); // the deferred op lands
        (uint64 d, uint64 c, uint64 a) = pm.usageOf(memberA1);
        assertEq(d, day + 1);
        assertEq(c, 1, "yesterday's ahead-reservation now counts today");
        assertEq(a, 0);
    }

    /// Review P1 (Sybil): many members of one sarraf share its budget.
    function test_sarrafBudget_boundsAllItsMembers() public {
        for (uint256 i; i < 4; ++i) {
            address m = address(uint160(0x5000 + i));
            _addMember(sarrafA, m);
            for (uint256 j; j < OPS; ++j) {
                vm.prank(ep);
                try pm.validatePaymasterUserOp(_op(m, _exec(address(iou), 0)), bytes32(0), MAXCOST) {} catch {}
            }
        }
        (, uint64 c, uint64 a) = pm.sarrafUsageOf(sarrafA);
        assertEq(c, SARRAF_OPS, "today's sarraf budget saturates");
        assertEq(a, 4 * OPS - SARRAF_OPS, "the rest is deferred, not sponsored now");
    }

    function test_sarrafDesk_isNotThrottledByTheCustomerQuota() public {
        for (uint256 i; i < OPS + 2; ++i) {
            assertEq(_validate(_op(sarrafA, _exec(address(pool), 0))), 0, "desk ops within sarraf budget");
        }
        (, uint64 c,) = pm.usageOf(sarrafA);
        assertEq(c, 0, "desk ops never touch the per-customer counter");
    }

    /// Review P1: fee extraction is bounded by caps on every gas/fee field.
    function test_gasAndFeeCaps() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou), 0));
        op.preVerificationGas = 400_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou), 0));
        op.verificationGasLimit = 1_500_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou), 0));
        op.callGasLimit = 1_000_001;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou), 0));
        op.maxFeePerGas = 0.5 gwei + 1;
        _expectGasCap(op);
        op = _op(memberA1, _exec(address(iou), 0));
        op.maxPriorityFeePerGas = 0.01 gwei + 1;
        _expectGasCap(op);
    }

    function _expectGasCap(UserOperation memory op) internal {
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        pm.validatePaymasterUserOp(op, bytes32(0), MAXCOST);
    }

    /// Review P2: a self-call may only manage owners — a nested execute to an
    /// arbitrary target is refused.
    function test_selfCall_nestedExecute_refused() public {
        bytes memory nested = abi.encodeWithSelector(bytes4(0xb61d27f6), attacker, 0, bytes(""));
        bytes memory cd = abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, nested);
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, cd), bytes32(0), MAXCOST);
    }

    function test_selfCall_addSecondDevice_allowed() public {
        bytes memory add = abi.encodeWithSelector(bytes4(0x29565e3b), bytes32(uint256(1)), bytes32(uint256(2)));
        bytes memory cd = abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, add);
        assertEq(_validate(_op(memberA1, cd)), 0);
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
        // its own small veto budget: 3 now, 3 deferred to tomorrow, then refused
        for (uint256 i; i < 3; ++i) assertEq(_validate(_op(acct, cancel)), 0, "veto sponsored");
        for (uint256 i; i < 3; ++i) assertGt(_validate(_op(acct, cancel)) >> 208, 0, "deferred");
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: daily quota"));
        pm.validatePaymasterUserOp(_op(acct, cancel), bytes32(0), MAXCOST);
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
        op.callGasLimit = 100_001;
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        pm.validatePaymasterUserOp(op, bytes32(0), MAXCOST);
    }

    /// Review F2: no sponsored address owners.
    function test_selfCall_addOwnerAddress_refused() public {
        bytes memory add = abi.encodeWithSelector(bytes4(0x0f0f3f24), attacker);
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(memberA1, abi.encodeWithSelector(bytes4(0xb61d27f6), memberA1, 0, add)),
            bytes32(0), MAXCOST);
    }

    function test_recoveryCancel_withoutPendingRequest_isNotFree() public {
        address acct = makeAddr("noRequest");
        bytes memory cancel = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0,
            abi.encodeCall(RecoveryModule.cancel, (acct)));
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: not a member"));
        pm.validatePaymasterUserOp(_op(acct, cancel), bytes32(0), MAXCOST);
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
        vm.prank(ep);
        vm.expectRevert(bytes("Paymaster: not a member"));
        pm.validatePaymasterUserOp(_op(outsider, cancel), bytes32(0), MAXCOST);
    }

    function test_funding_onlyOwnerWithdraws() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not owner"));
        pm.withdrawTo(payable(attacker), 1);
    }
}
