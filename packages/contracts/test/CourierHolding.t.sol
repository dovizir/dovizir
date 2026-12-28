// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase} from "./CourierBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// The demo stack: courier mode next to the no-words holding limit, and both
/// paymaster policies (courier relays, sponsored recovery words) in one.
contract CourierHoldingTest is CourierBase {
    bytes constant BLOCKED = "IouToken: recovery words needed";

    function setUp() public override {
        super.setUp();
        vm.clearMockedCalls(); // nobody has words from here on
    }

    function _giveWords(address a) internal {
        vm.mockCall(
            address(v.recoveryModule),
            abi.encodeWithSelector(RecoveryModule.hasRecoveryWords.selector, a),
            abi.encode(true)
        );
    }

    /// Only the pool and the vault slot: the relay needs no exemption because
    /// it moves hawala as an operator and never holds any.
    function test_relayIsNotExempt_andNeverHolds() public {
        assertFalse(v.iou.holdingExempt(address(v.courier)));
        assertFalse(v.iou.holdingExempt(address(relay)));
        assertFalse(v.iou.canReceive(address(relay), 1_000e6));
        assertTrue(v.iou.canReceive(address(v.pool), 1_000_000e6));

        CourierRelay.Authorization memory a = _auth(payer, payee, 400e6, keccak256("h0"));
        relay.relay(a, _sign(payerPk, a)); // neither side needs words under 1,000
        assertEq(_bal(address(relay)), 0);
        assertEq(_bal(payee), 400e6);
    }

    function test_relayToPayeeWithoutWords_stopsAtTheLimit_thenSettlesWithWords() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 1_000e6, keccak256("h1"));
        bytes memory sig = _sign(payerPk, a);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.RecoveryWords));
        vm.expectRevert(BLOCKED);
        relay.relay(a, sig);
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Unused), "note survives");

        _giveWords(payee);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.Ok));
        relay.relay(a, sig);
        assertEq(_bal(payee), 1_000e6);
    }

    function test_certifiedSarrafPayee_hasNoWordsExemption() public {
        // The fixture's sarraf already holds its own float; it has no words here.
        CourierRelay.Authorization memory a = _auth(payer, sarraf, 1e6, keccak256("h2"));
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.RecoveryWords));
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(BLOCKED);
        relay.relay(a, sig);
    }

    /// The batch the app sends to switch the words on is still sponsored by the
    /// paymaster that also sponsors courier relays.
    function test_courierPaymaster_alsoSponsorsRecoveryWords() public {
        address key = makeAddr("words");
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(payee, 0, abi.encodeWithSignature("addOwnerAddress(address)", key));
        calls[1] = DovizirPaymaster.Call(
            address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.setBackupKey, (1, key, new bytes(65)))
        );
        assertEq(_validate(payee, calls), 0);

        // The address owner alone is still refused.
        DovizirPaymaster.Call[] memory alone = new DovizirPaymaster.Call[](1);
        alone[0] = calls[0];
        _expectRefusal(payee, alone);
    }

    /// One batch using both policies keeps the courier note's time window.
    function test_batch_wordsAndRelay_keepsTheNoteWindow() public {
        address key = makeAddr("words");
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("h3"));
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](3);
        calls[0] = DovizirPaymaster.Call(payee, 0, abi.encodeWithSignature("addOwnerAddress(address)", key));
        calls[1] = DovizirPaymaster.Call(
            address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.setBackupKey, (1, key, new bytes(65)))
        );
        calls[2] =
            DovizirPaymaster.Call(address(relay), 0, abi.encodeCall(CourierRelay.relay, (a, _sign(payerPk, a))));
        uint256 vd = _validate(payee, calls);
        assertEq(uint48(vd >> 208), a.validAfter + 1);
        assertEq(uint48(vd >> 160), a.validBefore - 1);
    }

    function _op(address sender, DovizirPaymaster.Call[] memory calls) internal pure returns (UserOperation memory op) {
        op.sender = sender;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        op.callData = abi.encodeWithSelector(bytes4(0x34fcd5be), calls);
    }

    function _validate(address sender, DovizirPaymaster.Call[] memory calls) internal returns (uint256 vd) {
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (, vd) = pm.validatePaymasterUserOp(_op(sender, calls), bytes32(0), maxCost);
    }

    function _expectRefusal(address sender, DovizirPaymaster.Call[] memory calls) internal {
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        pm.validatePaymasterUserOp(_op(sender, calls), bytes32(0), maxCost);
    }
}
