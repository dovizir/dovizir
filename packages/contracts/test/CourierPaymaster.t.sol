// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase} from "./CourierBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {DeployCourier} from "../script/DeployCourier.s.sol";

/// DeployV1's policy with #84's proposed 400k general call-gas cap.
contract LowCallGasDeploy is DeployCourier {
    constructor() {
        maxCallGasLimit = 400_000;
    }
}

/// Courier sponsorship policy (the EntryPoint is impersonated; the fork test
/// runs the real EntryPoint + Coinbase passkey account end to end).
contract CourierPaymasterTest is CourierBase {
    bytes4 constant EXECUTE = 0xb61d27f6;
    bytes4 constant EXECUTE_BATCH = 0x34fcd5be;

    function _op(address sender, bytes memory callData) internal pure returns (UserOperation memory op) {
        op.sender = sender;
        op.verificationGasLimit = 100_000; // the paymaster's floor is 70k
        op.callData = callData;
    }

    function _relayCall(CourierRelay.Authorization memory a, bytes memory sig) internal view returns (bytes memory) {
        return abi.encodeWithSelector(EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.relay, (a, sig)));
    }

    function _validate(UserOperation memory op) internal returns (uint256 vd) {
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (, vd) = pm.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }

    function _expectRefusal(UserOperation memory op, string memory reason) internal {
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes(reason));
        pm.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }

    function _window(uint256 vd) internal pure returns (uint256 validAfter, uint256 validUntil) {
        validUntil = uint48(vd >> 160);
        validAfter = uint48(vd >> 208);
    }

    // --------------------------------------------------------------- sponsored

    function test_payeeRelaysOwnNote_sponsored_withNoteWindow() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("ok"));
        uint256 vd = _validate(_op(payee, _relayCall(a, _sign(payerPk, a))));
        (uint256 after_, uint256 until) = _window(vd);
        assertEq(after_, a.validAfter + 1, "EntryPoint refuses a premature note for free");
        assertEq(until, a.validBefore - 1, "EntryPoint refuses an expired note for free");
        assertEq(uint160(vd), 0, "no aggregator / sig failure");
    }

    function test_payerCancel_sponsoredWhateverTheNonceState() public {
        bytes memory cd =
            abi.encodeWithSelector(EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.cancelAuthorization, (bytes32("n"))));
        assertEq(_validate(_op(payer, cd)), 0);
        vm.prank(payer);
        relay.cancelAuthorization(bytes32("n"));
        _validate(_op(payer, cd)); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
    }

    function test_batch_intersectsWindows() public {
        CourierRelay.Authorization memory a1 = _auth(payer, payee, 10e6, keccak256("b1"));
        CourierRelay.Authorization memory a2 = _auth(payer, payee, 10e6, keccak256("b2"));
        a2.validAfter = a1.validAfter + 100;
        a2.validBefore = a1.validBefore - 100;
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(address(relay), 0, abi.encodeCall(CourierRelay.relay, (a1, _sign(payerPk, a1))));
        calls[1] = DovizirPaymaster.Call(address(relay), 0, abi.encodeCall(CourierRelay.relay, (a2, _sign(payerPk, a2))));
        uint256 vd = _validate(_op(payee, abi.encodeWithSelector(EXECUTE_BATCH, calls)));
        (uint256 after_, uint256 until) = _window(vd);
        assertEq(after_, a2.validAfter + 1);
        assertEq(until, a2.validBefore - 1);
    }

    // ----------------------------------------------------------------- refused

    function test_memberCannotCourierSomeoneElsesNote() public {
        // payee2 is a member, but the note pays `payee`: relaying it would
        // spend OUR gas as a free courier service for third parties.
        address other = makeAddr("otherMember");
        _member(other);
        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("3p"));
        _expectRefusal(_op(other, _relayCall(a, _sign(payerPk, a))), "Paymaster: courier payee must relay");
    }

    function test_nonMemberPayee_notSponsored() public {
        address outsider = makeAddr("outsider");
        CourierRelay.Authorization memory a = _auth(payer, outsider, 100e6, keccak256("out"));
        _expectRefusal(_op(outsider, _relayCall(a, _sign(payerPk, a))), "Paymaster: not a member");
    }

    function test_nonMemberPayer_sponsoredForMemberPayee() public {
        (address stranger, uint256 strangerPk) = makeAddrAndKey("stranger");
        // A stranger can hold hawala (it is transferable) and opt in...
        vm.prank(payer);
        v.iou.safeTransferFrom(payer, stranger, tranche, 100e6, "");
        vm.prank(stranger);
        v.iou.setApprovalForAll(address(relay), true);
        CourierRelay.Authorization memory a = _auth(stranger, payee, 100e6, keccak256("str"));
        // ...and a member payee's relay of it is sponsored like any member call.
        _validate(_op(payee, _relayCall(a, _sign(strangerPk, a)))); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
        // (and they still work unsponsored)
        relay.relay(a, _sign(strangerPk, a));
    }

    function test_doubleSpendLoser_sponsoredButRevertsInExecution() public {
        CourierRelay.Authorization memory a1 = _auth(payer, payee, 800e6, keccak256("w"));
        CourierRelay.Authorization memory a2 = _auth(payer, payee, 800e6, keccak256("l"));
        relay.relay(a1, _sign(payerPk, a1));
        _validate(_op(payee, _relayCall(a2, _sign(payerPk, a2)))); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
        bytes memory doomed = _sign(payerPk, a2);
        vm.expectRevert(bytes("IouToken: insufficient balance"));
        relay.relay(a2, doomed);
    }

    function test_replayedNote_sponsoredButRevertsInExecution() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("r"));
        bytes memory sig = _sign(payerPk, a);
        relay.relay(a, sig);
        _validate(_op(payee, _relayCall(a, sig))); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
        vm.expectRevert(bytes("Courier: authorization used"));
        relay.relay(a, sig);
    }

    function test_payeeOverCap_sponsoredButRevertsInExecution() public {
        _issue(payee, 1_950e6);
        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("cap"));
        _validate(_op(payee, _relayCall(a, _sign(payerPk, a)))); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
        bytes memory doomed = _sign(payerPk, a);
        vm.expectRevert(bytes("Guard: wallet cap"));
        relay.relay(a, doomed);
    }

    function test_payerNotOptedIn_sponsoredButRevertsInExecution() public {
        vm.prank(payer);
        v.iou.setApprovalForAll(address(relay), false);
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("o"));
        _validate(_op(payee, _relayCall(a, _sign(payerPk, a)))); // verify #87 V1: state-dependent, so decided in execution (quota-bounded)
        bytes memory doomed = _sign(payerPk, a);
        vm.expectRevert(bytes("IouToken: not owner nor approved"));
        relay.relay(a, doomed);
    }

    function test_badWindow_refusedInValidation() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("bw"));
        a.validBefore = a.validAfter + 31 days;
        _expectRefusal(_op(payee, _relayCall(a, _sign(payerPk, a))), "Paymaster: courier bad note");
        a.validBefore = a.validAfter + 1; // (validAfter, validBefore) holds no second
        a.nonce = keccak256("bw2");
        _expectRefusal(_op(payee, _relayCall(a, _sign(payerPk, a))), "Paymaster: courier window");
    }

    function test_otherRelaySelectors_refused() public {
        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.authorizationState, (payer, bytes32(0)))
        );
        _expectRefusal(_op(payee, cd), "Paymaster: courier call not allowed");
        cd = abi.encodeWithSelector(EXECUTE, address(relay), 0, hex"01");
        _expectRefusal(_op(payee, cd), "Paymaster: courier call not allowed");
    }

    function test_valueToRelay_refused() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("val"));
        bytes memory cd =
            abi.encodeWithSelector(EXECUTE, address(relay), 1, abi.encodeCall(CourierRelay.relay, (a, _sign(payerPk, a))));
        _expectRefusal(_op(payee, cd), "Paymaster: value transfer");
    }

    function test_v1Paymaster_isWiredToItsOwnRelay() public view {
        // One paymaster: DeployV1 deploys the relay and wires it in.
        assertEq(address(v.paymaster.courier()), address(v.courier));
        assertFalse(v.paymaster.isTarget(address(v.courier)), "never a plain target");
        assertEq(address(v.courier.iou()), address(v.iou));
        assertEq(v.courier.accountFactory(), v.cbFactory);
    }

    function test_legacyStack_replacementPaymaster_samePolicy() public {
        // DeployCourier (stacks deployed before the relay): same contract and
        // parameters as the v1 paymaster, plus the new relay.
        DeployCourier.Courier memory c = dep.deployCourier(v);
        assertEq(address(c.paymaster.courier()), address(c.relay));
        assertEq(c.paymaster.opsPerDay(), v.paymaster.opsPerDay());
        assertEq(c.paymaster.sarrafOpsPerDay(), v.paymaster.sarrafOpsPerDay());
        assertEq(c.paymaster.maxCostPerOp(), v.paymaster.maxCostPerOp());
        assertEq(c.paymaster.maxCallGasLimit(), v.paymaster.maxCallGasLimit());
        assertEq(c.paymaster.maxFeePerGas(), v.paymaster.maxFeePerGas());
        assertTrue(c.paymaster.isTarget(address(v.iou)));
    }

    // ------------------------------------------------------ courier call gas

    function test_courierRelay_ownCallGasCap() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("cgl"));
        UserOperation memory op = _op(payee, _relayCall(a, _sign(payerPk, a)));
        op.callGasLimit = pm.COURIER_CALL_GAS();
        _validate(op);
        op.callGasLimit += 1;
        // Tighter than maxCallGasLimit (1M here): a relay's failure cannot be
        // ruled out in validation, so its cap bounds the residual cost.
        assertGt(pm.maxCallGasLimit(), op.callGasLimit);
        _expectRefusal(op, "Paymaster: gas over cap");
    }

    function test_courierCap_replacesALowerGeneralCap() public {
        // A paymaster with #84's tighter 400k general cap still sponsors a
        // measured relay (~0.53M padded), and only a single relay call.
        LowCallGasDeploy low = new LowCallGasDeploy();
        DovizirPaymaster p2 = low.paymasterFor(v, address(relay));
        assertEq(p2.maxCallGasLimit(), 400_000);
        p2.depositFor{value: 1 ether}(sarraf);
        uint256 maxCost = p2.maxCostPerOp();
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("low"));
        bytes memory inner = abi.encodeCall(CourierRelay.relay, (a, _sign(payerPk, a)));

        UserOperation memory op = _op(payee, abi.encodeWithSelector(EXECUTE, address(relay), 0, inner));
        op.callGasLimit = 600_000;
        vm.prank(v.entryPoint);
        p2.validatePaymasterUserOp(op, bytes32(0), maxCost);

        // Not a relay: the general cap.
        UserOperation memory other = _op(
            payee, abi.encodeWithSelector(EXECUTE, address(v.iou), 0, abi.encodeWithSignature("setApprovalForAll(address,bool)", address(1), true))
        );
        other.callGasLimit = 600_000;
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        p2.validatePaymasterUserOp(other, bytes32(0), maxCost);

        // A batch holding a relay: the general cap too.
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](1);
        calls[0] = DovizirPaymaster.Call(address(relay), 0, inner);
        UserOperation memory batch = _op(payee, abi.encodeWithSelector(EXECUTE_BATCH, calls));
        batch.callGasLimit = 600_000;
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        p2.validatePaymasterUserOp(batch, bytes32(0), maxCost);

        // A cancel is not a relay either.
        UserOperation memory cancel = _op(
            payer, abi.encodeWithSelector(EXECUTE, address(relay), 0, abi.encodeCall(CourierRelay.cancelAuthorization, (bytes32("n"))))
        );
        cancel.callGasLimit = 600_000;
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        p2.validatePaymasterUserOp(cancel, bytes32(0), maxCost);
    }

    function test_paymaster_otherRelay_isNotATarget() public {
        // A relay the paymaster was not built for is refused outright.
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("v1"));
        bytes memory cd = _relayCall(a, _sign(payerPk, a));
        uint256 maxCost = v.paymaster.maxCostPerOp();
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: target not allowed"));
        v.paymaster.validatePaymasterUserOp(_op(payee, cd), bytes32(0), maxCost);
    }

    function test_constructor_relayCannotBeAPlainTarget() public {
        address[] memory targets = new address[](1);
        targets[0] = address(relay);
        DovizirPaymaster.Config memory c = DovizirPaymaster.Config({
            entryPoint: pm.entryPoint(),
            owner: maintainer,
            accountFactory: address(factory),
            members: pm.members(),
            sarrafs: pm.sarrafs(),
            recovery: pm.recovery(),
            usdt: address(usdt),
            opsPerDay: 1,
            sarrafOpsPerDay: 1,
            maxCostPerOp: 1,
            maxPreVerificationGas: 1,
            maxVerificationGasLimit: 1,
            maxCallGasLimit: 1,
            maxFeePerGas: 1,
            maxPriorityFeePerGas: 1,
            courier: address(relay)
        });
        vm.expectRevert(bytes("Paymaster: bad target"));
        new DovizirPaymaster(c, targets);
    }

    // ----------------------------------------------------------- quotas apply

    function test_courierRelays_countAgainstDailyQuota() public {
        uint256 quota = pm.opsPerDay();
        // Roll the payee's budget day to today, as a first postOp does.
        CourierRelay.Authorization memory first = _auth(payer, payee, 1e6, keccak256("first"));
        UserOperation memory op = _op(payee, _relayCall(first, _sign(payerPk, first)));
        uint256 maxCost = pm.maxCostPerOp();
        vm.prank(v.entryPoint);
        (bytes memory ctx,) = pm.validatePaymasterUserOp(op, bytes32(0), maxCost);
        vm.prank(v.entryPoint);
        pm.postOp(0, ctx, 0);
        for (uint256 i; i < quota; ++i) {
            CourierRelay.Authorization memory a = _auth(payer, payee, 1e6, keccak256(abi.encode("q", i)));
            assertEq(_window0(_validate(_op(payee, _relayCall(a, _sign(payerPk, a))))), a.validAfter + 1);
        }
        // Over today's budget: deferred to tomorrow's midnight, note window kept.
        CourierRelay.Authorization memory b = _auth(payer, payee, 1e6, keccak256("over"));
        uint256 vd = _validate(_op(payee, _relayCall(b, _sign(payerPk, b))));
        (uint256 after_, uint256 until) = _window(vd);
        assertEq(after_, (block.timestamp / 1 days + 1) * 1 days, "deferred to the next midnight");
        assertEq(until, b.validBefore - 1);
    }

    function _window0(uint256 vd) internal pure returns (uint256 a) {
        (a,) = _window(vd);
    }

    /// Fuzz: whatever a relayer claims, sponsorship never extends beyond the
    /// signed note's own window and never to a sender other than its payee.
    function testFuzz_sponsorshipBoundToNote(address sender, uint256 amount, uint32 lifetime) public {
        amount = bound(amount, 1, 1_000e6);
        uint256 life = bound(uint256(lifetime), 2, 30 days);
        CourierRelay.Authorization memory a = _auth(payer, payee, amount, keccak256(abi.encode(amount, life)));
        a.validBefore = a.validAfter + life;
        bytes memory cd = _relayCall(a, _sign(payerPk, a));
        if (sender != payee) {
            vm.prank(v.entryPoint);
            vm.expectRevert();
            pm.validatePaymasterUserOp(_op(sender, cd), bytes32(0), 1);
            return;
        }
        (uint256 after_, uint256 until) = _window(_validate(_op(payee, cd)));
        assertGt(after_, a.validAfter);
        assertLt(until, a.validBefore);
    }
}
