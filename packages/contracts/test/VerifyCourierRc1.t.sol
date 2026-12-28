// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase} from "./CourierBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";

/// A "payer" contract whose ERC-1271 check burns every unit of gas it is given.
/// Anyone can deploy one and sign nothing: a member payee's relay of a note
/// "from" it passes validation (calldata only) and burns the whole call gas.
contract GasBurningPayer {
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        uint256 x;
        while (gasleft() > 2_000) x = uint256(keccak256(abi.encode(x)));
        return 0xffffffff;
    }
}

/// Independent verification of PR #93 (courier on RC1, one paymaster).
///
/// R1: COURIER_CALL_GAS is documented as THE residual cost bound of a relay
/// ("this cap times the quota"), and it is tighter than RC1's general 1M cap.
/// But only a single execute(relay, ...) got it: wrapping the same relay in a
/// one-element executeBatch fell back to maxCallGasLimit, so a member relaying
/// a note "from" a gas-burning contract spent up to 1M, not 600k, per op.
contract VerifyCourierRc1Test is CourierBase {
    bytes4 constant EXECUTE = 0xb61d27f6;
    bytes4 constant EXECUTE_BATCH = 0x34fcd5be;

    function _validate(UserOperation memory op) internal returns (uint256 vd) {
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (, vd) = pm.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }

    function _batchOf(bytes memory inner) internal view returns (bytes memory) {
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](1);
        calls[0] = DovizirPaymaster.Call(address(relay), 0, inner);
        return abi.encodeWithSelector(EXECUTE_BATCH, calls);
    }

    function test_verify93_R1_batchedRelay_keepsTheCourierCap() public {
        assertGt(pm.maxCallGasLimit(), pm.COURIER_CALL_GAS(), "fixture: RC1's general cap is the higher one");
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("batch-cap"));
        bytes memory inner = abi.encodeCall(CourierRelay.relay, (a, _sign(payerPk, a)));

        UserOperation memory op;
        op.sender = payee;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        op.callData = _batchOf(inner);
        op.callGasLimit = pm.COURIER_CALL_GAS();
        _validate(op); // a batched relay is still sponsored...

        op.callGasLimit = pm.maxCallGasLimit(); // ...but never above the courier cap
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        pm.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }

    function test_verify93_R1_batchWithoutRelay_keepsTheGeneralCap() public {
        UserOperation memory op;
        op.sender = payee;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](1);
        calls[0] = DovizirPaymaster.Call(
            address(v.iou), 0, abi.encodeWithSignature("setApprovalForAll(address,bool)", address(relay), true)
        );
        op.callData = abi.encodeWithSelector(EXECUTE_BATCH, calls);
        op.callGasLimit = pm.maxCallGasLimit();
        _validate(op);
    }

    /// Why the cap is the bound: a note "from" a contract nobody controls but
    /// the attacker is sponsored (sender is the member payee) and burns all
    /// of the call gas it is given in the 1271 staticcall.
    function test_verify93_gasBurningPayer_burnsTheCallGas() public {
        GasBurningPayer burner = new GasBurningPayer();
        CourierRelay.Authorization memory a = _auth(address(burner), payee, 10e6, keccak256("burn"));
        bytes memory sig = hex"00";
        UserOperation memory op;
        op.sender = payee;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        op.callData = abi.encodeWithSelector(EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.relay, (a, sig)));
        op.callGasLimit = pm.COURIER_CALL_GAS();
        _validate(op); // sponsored: validation cannot tell

        uint256 g = gasleft();
        (bool ok,) = address(relay).call{gas: 600_000}(abi.encodeCall(CourierRelay.relay, (a, sig)));
        uint256 used = g - gasleft();
        assertFalse(ok, "never settles");
        assertGt(used, 590_000, "the whole call gas is burned");
        emit log_named_uint("gas burned by one doomed relay (of 600k)", used);
    }
}
