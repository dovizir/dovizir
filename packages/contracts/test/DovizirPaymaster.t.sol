// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {DovizirPaymaster, UserOperation, IEntryPointV06, IMembership, ICertification} from "../src/DovizirPaymaster.sol";

/// Policy unit tests: the EntryPoint is impersonated. The fork test runs the
/// real EntryPoint v0.6 + a real Coinbase account end to end.
contract DovizirPaymasterTest is ArmBase {
    DovizirPaymaster internal pm;
    address internal ep = makeAddr("entrypoint");
    address internal maintainer = makeAddr("maintainer");
    address internal factory = makeAddr("cbFactory");
    address internal handles = makeAddr("handles");
    uint256 constant OPS = 3;
    uint256 constant MAXCOST = 0.001 ether;

    function setUp() public override {
        super.setUp();
        address[] memory targets = new address[](3);
        targets[0] = address(iou);
        targets[1] = address(pool);
        targets[2] = handles;
        pm = new DovizirPaymaster(
            IEntryPointV06(ep), maintainer, factory, IMembership(address(registry)),
            ICertification(address(sarrafRegistry)), address(usdt), targets, OPS, MAXCOST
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

    function test_selfCall_allowed_forOwnerManagement() public {
        assertEq(_validate(_op(memberA1, _exec(memberA1, 0))), 0);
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

    /// Daily quota without reading the clock in validation: once spent, the op
    /// is marked valid only from the next day; postOp resets on a new day.
    function test_dailyQuota_defersToNextDay_noTimestampInValidation() public {
        uint256 t0 = vm.getBlockTimestamp();
        uint256 day = t0 / 1 days;
        for (uint256 i; i < OPS; ++i) {
            assertEq(_validate(_op(memberA1, _exec(address(iou), 0))), 0);
            vm.prank(ep);
            pm.postOp(0, abi.encode(memberA1), 1);
        }
        uint256 vd = _validate(_op(memberA1, _exec(address(iou), 0)));
        assertEq(vd >> 208, (day + 1) * 1 days, "validAfter = next midnight");
        assertEq(uint160(vd), 0, "not a signature failure");

        vm.warp((day + 1) * 1 days + 5);
        vm.prank(ep);
        pm.postOp(0, abi.encode(memberA1), 1); // the deferred op lands next day
        (uint64 d, uint64 c) = pm.usageOf(memberA1);
        assertEq(d, day + 1);
        assertEq(c, 1, "counter reset on the new day");
        assertEq(_validate(_op(memberA1, _exec(address(iou), 0))), 0);
    }

    function test_funding_onlyOwnerWithdraws() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not owner"));
        pm.withdrawTo(payable(attacker), 1);
    }
}
