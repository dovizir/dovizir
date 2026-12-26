// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase} from "./CourierBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

/// Independent verification of PR #87 (courier mode), paymaster side.
///
/// V1 (availability): the v1.1 paymaster's courier validation read state that
/// someone OTHER than the op's sender can change: the payer's approval and
/// balance, the note's nonce (anyone may relay a note directly), the payee's
/// cap headroom and the payer's membership. ERC-7562 lets a staked paymaster
/// read it (STO-033), but a staked paymaster then owns the failure: when that
/// state flips between mempool admission and bundling, the op fails the
/// bundler's second validation with AA33, and Alto 0.0.21 (safe mode, as in
/// ops/prod) does NOT decrease the paymaster's opsSeen for an AA3x failure of
/// an unstaked sender. One cheap tx by a payer (opt out, or move the balance)
/// flips every queued relay of its notes at once; enough of them throttle and
/// then ban THE paymaster (the only one: v1.1 replaces v1's), stopping all
/// sponsored ops. A flip that lands in the same block as the bundle reverts
/// the WHOLE handleOps on-chain (FailedOp), at the bundler's cost, delaying
/// every honest op in it. Fix: courier validation reads only calldata; doomed
/// relays revert in execution at a cost bounded by the v1 quotas (as any other
/// reverting member call), and the app keeps the free refusal by running
/// preflight before it sends.
///
/// V2: a note with validBefore == 1 mapped to validUntil 0, which the
/// EntryPoint reads as "no expiry": the op stayed sponsorable forever while
/// relay() always reverts "expired" — validation passes, execution fails,
/// every time, at our cost.
contract VerifyCourierTest is CourierBase {
    bytes4 constant EXECUTE = 0xb61d27f6;

    function _op(address sender, bytes memory callData) internal pure returns (UserOperation memory op) {
        op.sender = sender;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        op.callData = callData;
    }

    function _relayCall(CourierRelay.Authorization memory a, bytes memory sig) internal view returns (bytes memory) {
        return abi.encodeWithSelector(EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.relay, (a, sig)));
    }

    /// Would the paymaster accept `op` right now? (state is rolled back, as a
    /// bundler's simulation is)
    function _validates(UserOperation memory op) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (ok,) = address(pm).call(abi.encodeCall(pm.validatePaymasterUserOp, (op, bytes32(0), maxCost)));
        vm.revertToState(snap);
    }

    // ------------------------------------------------------------------- V1

    /// A stranger (no membership, no IOUs, no privileges) who saw the note
    /// (the link, or the bundler's pending handleOps calldata) relays it
    /// himself: the payee's queued op must not start failing validation.
    function test_V1_strangerFrontRun_doesNotFlipPayeeValidation() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("fr"));
        bytes memory sig = _sign(payerPk, a);
        UserOperation memory op = _op(payee, _relayCall(a, sig));
        assertTrue(_validates(op), "admitted to the mempool");

        vm.prank(makeAddr("stranger"));
        relay.relay(a, sig);

        assertTrue(_validates(op), "a stranger's tx flipped the payee's validation (AA33 at bundling)");
    }

    /// One tx by the payer flips EVERY queued relay of its notes, across any
    /// number of (Sybil) payees.
    function test_V1_payerOptOut_doesNotFlipQueuedRelays() public {
        uint256 n = 8;
        UserOperation[] memory ops = new UserOperation[](n);
        for (uint256 i; i < n; ++i) {
            address p = makeAddr(string(abi.encode("sybil", i)));
            _member(p);
            CourierRelay.Authorization memory a = _auth(payer, p, 1e6, keccak256(abi.encode("s", i)));
            ops[i] = _op(p, _relayCall(a, _sign(payerPk, a)));
            assertTrue(_validates(ops[i]), "admitted");
        }

        vm.prank(payer);
        v.iou.setApprovalForAll(address(relay), false);

        uint256 flipped;
        for (uint256 i; i < n; ++i) {
            if (!_validates(ops[i])) flipped++;
        }
        assertEq(flipped, 0, "one payer tx flipped queued ops into paymaster-attributed failures");
    }

    /// Same with the payer spending its balance online.
    function test_V1_payerSpends_doesNotFlipQueuedRelay() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 600e6, keccak256("sp"));
        UserOperation memory op = _op(payee, _relayCall(a, _sign(payerPk, a)));
        assertTrue(_validates(op), "admitted");
        vm.prank(payer);
        v.iou.safeTransferFrom(payer, makeAddr("elsewhere"), tranche, 500e6, "");
        assertTrue(_validates(op), "payer's spend flipped the payee's validation");
    }

    /// Anyone holding IOUs can push the payee to its cap.
    function test_V1_capHeadroomTakenByOthers_doesNotFlipQueuedRelay() public {
        _issue(payee, 1_850e6);
        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("cp"));
        UserOperation memory op = _op(payee, _relayCall(a, _sign(payerPk, a)));
        assertTrue(_validates(op), "admitted");
        address griefer = makeAddr("griefer");
        _member(griefer);
        _issue(griefer, 100e6);
        vm.prank(griefer);
        v.iou.safeTransferFrom(griefer, payee, tranche, 60e6, "");
        assertTrue(_validates(op), "a third party's 60 USDT gift flipped the payee's validation");
    }

    /// The cancel race the other way: the payer's queued sponsored cancel is
    /// flipped when the payee (or anyone) relays the note first.
    function test_V1_cancelRace_doesNotFlipPayerCancel() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("cr"));
        bytes memory sig = _sign(payerPk, a);
        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.cancelAuthorization, (a.nonce))
        );
        UserOperation memory op = _op(payer, cd);
        assertTrue(_validates(op), "admitted");
        relay.relay(a, sig); // the payee won the race (unsponsored here; same effect)
        assertTrue(_validates(op), "the relay flipped the payer's cancel validation");
        // Outcome is still decided on-chain: the cancel reverts in execution and
        // the payee keeps the money (relay won); the payer's app must not have
        // shown "cancelled" before its cancel was mined.
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Relayed));
    }

    // ------------------------------------------------------------------- V2

    function test_V2_validBeforeOne_isNotSponsoredForever() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("v2"));
        a.validAfter = 0;
        a.validBefore = 1; // window (0, 1) holds no second; relay() always reverts "expired"
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: expired"));
        relay.relay(a, sig);

        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (bool ok, bytes memory ret) =
            address(pm).call(abi.encodeCall(pm.validatePaymasterUserOp, (_op(payee, _relayCall(a, sig)), bytes32(0), maxCost)));
        if (ok) {
            (, uint256 vd) = abi.decode(ret, (bytes, uint256));
            uint48 validUntil = uint48(vd >> 160);
            assertTrue(validUntil != 0, "sponsored with validUntil 0 = never expires, but always reverts");
            fail();
        }
    }

    function test_maxValidity_matchesRelay() public view {
        assertEq(pm.COURIER_MAX_VALIDITY(), relay.MAX_VALIDITY());
    }

    /// The fixed policy still refuses everything decidable from calldata.
    function test_staticRefusals_kept() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("st"));
        bytes memory sig = _sign(payerPk, a);
        // someone else's note
        address other = makeAddr("other");
        _member(other);
        assertFalse(_validates(_op(other, _relayCall(a, sig))), "payee binding");
        // window too long / empty
        CourierRelay.Authorization memory b = _auth(payer, payee, 10e6, keccak256("st"));
        b.validBefore = b.validAfter + 31 days;
        assertFalse(_validates(_op(payee, _relayCall(b, sig))), "window > 30d");
        b.validBefore = b.validAfter + 1;
        assertFalse(_validates(_op(payee, _relayCall(b, sig))), "empty window");
        // zero amount
        b = _auth(payer, payee, 0, keccak256("z"));
        assertFalse(_validates(_op(payee, _relayCall(b, sig))), "zero amount");
        // the honest note
        assertTrue(_validates(_op(payee, _relayCall(a, sig))), "honest note sponsored");
    }
}
