// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CourierBase, MockWallet, MockFactory} from "./CourierBase.sol";
import {CourierRelay, ICourierIou} from "../src/CourierRelay.sol";
import {AuthLib} from "dovizir-acceptance/AuthLib.sol";

contract CourierRelayTest is CourierBase {
    event CourierTransfer(
        address indexed from, address indexed to, bytes32 indexed nonce, uint256 id, uint256 amount, address relayer
    );

    // ------------------------------------------------------------ happy paths

    function test_eoaNote_relayedByAnyCourier_paysSignedPayee() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 250e6, keccak256("n1"));
        bytes memory sig = _sign(payerPk, a);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.Ok));

        vm.expectEmit(address(relay));
        emit CourierTransfer(payer, payee, a.nonce, tranche, 250e6, courierEoa);
        vm.prank(courierEoa);
        relay.relay(a, sig);

        assertEq(_bal(payer), 750e6);
        assertEq(_bal(payee), 250e6);
        assertEq(_bal(courierEoa), 0, "courier gets nothing");
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Relayed));
        assertTrue(relay.authorizationState(payer, a.nonce));
    }

    function test_smartAccount_erc1271() public {
        (address owner, uint256 ownerPk) = makeAddrAndKey("wallet-owner");
        MockWallet w = new MockWallet(owner);
        _member(address(w));
        vm.prank(address(w));
        v.iou.setApprovalForAll(address(relay), true);
        _issue(address(w), 100e6);

        CourierRelay.Authorization memory a = _auth(address(w), payee, 40e6, keccak256("sa"));
        relay.relay(a, _sign(ownerPk, a));
        assertEq(_bal(payee), 40e6);
        assertEq(_bal(address(w)), 60e6);
    }

    function test_smartAccount_wrongOwner_rejected() public {
        (address owner,) = makeAddrAndKey("wallet-owner");
        MockWallet w = new MockWallet(owner);
        _member(address(w));
        vm.prank(address(w));
        v.iou.setApprovalForAll(address(relay), true);
        _issue(address(w), 100e6);
        CourierRelay.Authorization memory a = _auth(address(w), payee, 40e6, keccak256("sa"));
        // A 65-byte sig by someone else: 1271 says no, and ecrecover != wallet.
        bytes memory sig = _sign(payeePk, a);
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, sig);
    }

    function _counterfactual() internal returns (address acct, uint256 ownerPk, bytes memory factoryCalldata) {
        address owner;
        (owner, ownerPk) = makeAddrAndKey("cf-owner");
        bytes32 salt = keccak256("cf");
        acct = factory.getAddress(owner, salt);
        factoryCalldata = abi.encodeCall(MockFactory.createAccount, (owner, salt));
        _member(acct);
        _issue(acct, 100e6);
        // Test-only shortcut: an undeployed account cannot send an approval in
        // production (opting in deploys it); here we exercise the 6492 path.
        vm.prank(acct);
        v.iou.setApprovalForAll(address(relay), true);
        vm.setNonceUnsafe(acct, 0); // the prank bumped it; CREATE2 needs a fresh address
    }

    function test_erc6492_counterfactualAccount_deployedThenVerified() public {
        (address acct, uint256 ownerPk, bytes memory fcd) = _counterfactual();
        assertEq(acct.code.length, 0);
        CourierRelay.Authorization memory a = _auth(acct, payee, 30e6, keccak256("6492"));
        bytes memory sig = abi.encodePacked(abi.encode(address(factory), fcd, _sign(ownerPk, a)), ERC6492_MAGIC);
        relay.relay(a, sig);
        assertGt(acct.code.length, 0, "deployed by the relay");
        assertEq(_bal(payee), 30e6);
    }

    function test_erc6492_alreadyDeployed_factoryIgnored() public {
        (address acct, uint256 ownerPk, bytes memory fcd) = _counterfactual();
        (bool ok,) = address(factory).call(fcd); // the account deploys itself first
        assertTrue(ok);
        CourierRelay.Authorization memory a = _auth(acct, payee, 30e6, keccak256("6492b"));
        // Even a bogus factory address is ignored once the account exists.
        bytes memory sig = abi.encodePacked(abi.encode(address(0xBAD), fcd, _sign(ownerPk, a)), ERC6492_MAGIC);
        relay.relay(a, sig);
        assertEq(_bal(payee), 30e6);
    }

    function test_erc6492_unknownFactory_refused() public {
        (address acct, uint256 ownerPk, bytes memory fcd) = _counterfactual();
        MockFactory rogue = new MockFactory();
        CourierRelay.Authorization memory a = _auth(acct, payee, 30e6, keccak256("6492c"));
        bytes memory sig = abi.encodePacked(abi.encode(address(rogue), fcd, _sign(ownerPk, a)), ERC6492_MAGIC);
        vm.expectRevert(bytes("Courier: unknown factory"));
        relay.relay(a, sig);
    }

    function test_erc6492_factoryDeploysSomeoneElse_refused() public {
        (address acct, uint256 ownerPk,) = _counterfactual();
        bytes memory other = abi.encodeCall(MockFactory.createAccount, (address(0x1234), keccak256("other")));
        CourierRelay.Authorization memory a = _auth(acct, payee, 30e6, keccak256("6492d"));
        bytes memory sig = abi.encodePacked(abi.encode(address(factory), other, _sign(ownerPk, a)), ERC6492_MAGIC);
        vm.expectRevert(bytes("Courier: account not deployed"));
        relay.relay(a, sig);
    }

    // ------------------------------------------------------- one-time + cancel

    function test_nonce_singleUse() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("once"));
        bytes memory sig = _sign(payerPk, a);
        relay.relay(a, sig);
        vm.expectRevert(bytes("Courier: authorization used"));
        relay.relay(a, sig);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.NonceUsed));
        assertEq(_bal(payee), 10e6);
    }

    function test_cancel_voidsNote_andOnlyForCaller() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("c"));
        bytes memory sig = _sign(payerPk, a);
        vm.prank(payee); // someone else cancelling "the same nonce" only touches their own slot
        relay.cancelAuthorization(a.nonce);
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Unused));
        vm.prank(payer);
        relay.cancelAuthorization(a.nonce);
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Canceled));
        vm.expectRevert(bytes("Courier: authorization used"));
        relay.relay(a, sig);
        vm.prank(payer);
        vm.expectRevert(bytes("Courier: authorization used"));
        relay.cancelAuthorization(a.nonce);
    }

    // -------------------------------------------------------------------- time

    function test_window_enforced() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("t"));
        a.validAfter = block.timestamp + 1 hours;
        a.validBefore = block.timestamp + 2 hours;
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: not yet valid"));
        relay.relay(a, sig);
        vm.warp(a.validAfter); // strictly after is required
        vm.expectRevert(bytes("Courier: not yet valid"));
        relay.relay(a, sig);
        vm.warp(a.validBefore);
        vm.expectRevert(bytes("Courier: expired"));
        relay.relay(a, sig);
        vm.warp(a.validAfter + 1);
        relay.relay(a, sig);
    }

    function test_window_tooLong_refused() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("long"));
        a.validBefore = a.validAfter + 30 days + 1;
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: window too long"));
        relay.relay(a, sig);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.BadWindow));
    }

    // ------------------------------------------------------------ binding

    function test_tampering_eachField_breaksSignature() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("bind"));
        bytes memory sig = _sign(payerPk, a);
        address thief = makeAddr("thief");
        for (uint256 f; f < 6; ++f) {
            CourierRelay.Authorization memory b = _copy(a);
            if (f == 0) b.to = thief;
            if (f == 1) b.amount = 11e6;
            if (f == 2) b.id = uint256(uint160(makeAddr("otherSarraf")));
            if (f == 3) b.validBefore = a.validBefore + 1;
            if (f == 4) b.validAfter = a.validAfter - 1;
            if (f == 5) b.nonce = keccak256("other");
            vm.expectRevert();
            relay.relay(b, sig);
        }
        relay.relay(a, sig);
        assertEq(_bal(thief), 0);
        assertEq(_bal(payee), 10e6);
    }

    function testFuzz_frontRunner_cannotRedirect(address thief, uint256 amount) public {
        vm.assume(thief != payee && thief != address(0) && thief != payer && thief != sarraf);
        amount = bound(amount, 1, 1_000e6);
        CourierRelay.Authorization memory a = _auth(payer, payee, amount, keccak256(abi.encode(amount)));
        bytes memory sig = _sign(payerPk, a);
        CourierRelay.Authorization memory b = _copy(a);
        b.to = thief;
        vm.prank(thief);
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(b, sig);
        // The front-runner CAN relay the original — which only pays the payee.
        vm.prank(thief);
        relay.relay(a, sig);
        assertEq(_bal(payee), amount);
        assertEq(_bal(thief), 0);
    }

    function testFuzz_amountTamper_neverSettles(uint256 signed, uint256 claimed) public {
        signed = bound(signed, 1, 500e6);
        claimed = bound(claimed, 1, 1_000e6);
        vm.assume(claimed != signed);
        CourierRelay.Authorization memory a = _auth(payer, payee, signed, keccak256("amt"));
        bytes memory sig = _sign(payerPk, a);
        a.amount = claimed;
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, sig);
    }

    function _copy(CourierRelay.Authorization memory a) internal pure returns (CourierRelay.Authorization memory) {
        return abi.decode(abi.encode(a), (CourierRelay.Authorization));
    }

    function test_chainBinding() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("chain"));
        bytes memory sig = _sign(payerPk, a);
        uint256 home = block.chainid;
        vm.chainId(home + 1);
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, sig);
        vm.chainId(home);
        relay.relay(a, sig);
    }

    function test_contractBinding_otherRelayRefuses() public {
        CourierRelay other = new CourierRelay(ICourierIou(address(v.iou)), address(factory));
        _optInTo(payer, address(other));
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("ctr"));
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: invalid signature"));
        other.relay(a, sig);
    }

    function _optInTo(address who, address op) internal {
        vm.prank(who);
        v.iou.setApprovalForAll(op, true);
    }

    function test_iouTokenAuthorization_notReplayableHere() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("x"));
        bytes32 iouDigest = AuthLib.transferAuthDigest(
            address(v.iou), a.from, a.to, a.id, a.amount, a.validAfter, a.validBefore, a.nonce
        );
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(payerPk, iouDigest);
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, abi.encodePacked(r, s, vv));
    }

    function test_highS_and_badV_rejected() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("mall"));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(payerPk, relay.hashAuthorization(a));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), vv == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, flipped);
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, abi.encodePacked(r, s, uint8(vv - 27)));
        vm.expectRevert(bytes("Courier: invalid signature"));
        relay.relay(a, hex"");
    }

    function test_badParties_and_zeroAmount() public {
        CourierRelay.Authorization memory a = _auth(payer, payer, 10e6, keccak256("self"));
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: bad parties"));
        relay.relay(a, sig);
        a = _auth(payer, address(0), 10e6, keccak256("zero"));
        sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: bad parties"));
        relay.relay(a, sig);
        a = _auth(payer, payee, 0, keccak256("nil"));
        sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Courier: zero amount"));
        relay.relay(a, sig);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.ZeroAmount));
    }

    // ------------------------------------------------ promise, not cash

    function test_doubleSpend_secondNoteFailsAtRelay() public {
        // Two notes, each fully covered alone, together 1.5x the balance.
        CourierRelay.Authorization memory a1 = _auth(payer, payee, 750e6, keccak256("d1"));
        address payee2 = makeAddr("payee2");
        CourierRelay.Authorization memory a2 = _auth(payer, payee2, 750e6, keccak256("d2"));
        bytes memory s1 = _sign(payerPk, a1);
        bytes memory s2 = _sign(payerPk, a2);
        assertEq(uint8(relay.preflight(a2)), uint8(CourierRelay.Preflight.Ok), "both look fine offline");

        relay.relay(a1, s1);
        assertEq(uint8(relay.preflight(a2)), uint8(CourierRelay.Preflight.InsufficientBalance));
        vm.expectRevert(bytes("IouToken: insufficient balance"));
        relay.relay(a2, s2);
        assertEq(_bal(payee2), 0);
        assertEq(uint8(relay.stateOf(payer, a2.nonce)), uint8(CourierRelay.State.Unused), "still pending");

        // If the payer is topped up before expiry, the late note still settles.
        _issue(payer, 500e6);
        relay.relay(a2, s2);
        assertEq(_bal(payee2), 750e6);
    }

    function test_payerSpendsOnline_noteFails() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 600e6, keccak256("online"));
        bytes memory sig = _sign(payerPk, a);
        vm.prank(payer);
        v.iou.safeTransferFrom(payer, makeAddr("elsewhere"), tranche, 500e6, "");
        vm.expectRevert(bytes("IouToken: insufficient balance"));
        relay.relay(a, sig);
    }

    function test_notOptedIn_refused() public {
        vm.prank(payer);
        v.iou.setApprovalForAll(address(relay), false);
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("opt"));
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.NotOptedIn));
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("IouToken: not owner nor approved"));
        relay.relay(a, sig);
    }

    // ----------------------------------------------------------------- caps

    function test_payeeWalletCap_atRelayTime_noteStaysPending() public {
        // Payee fills up to 1,900 of its 2,000 cap after the note was signed.
        CourierRelay.Authorization memory a = _auth(payer, payee, 200e6, keccak256("cap"));
        bytes memory sig = _sign(payerPk, a);
        _issue(payee, 1_900e6);
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.WalletCap));
        vm.expectRevert(bytes("Guard: wallet cap"));
        relay.relay(a, sig);
        assertEq(uint8(relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Unused));

        // Payee makes room; the same note now settles.
        vm.prank(payee);
        v.iou.safeTransferFrom(payee, makeAddr("spent"), tranche, 100e6, "");
        relay.relay(a, sig);
        assertEq(v.iou.totalBalanceOf(payee), 2_000e6);
    }

    function test_capCountsAllTranches() public {
        address sarraf2 = makeAddr("sarraf2");
        usdt.mint(sarraf2, 100_000e6);
        vm.startPrank(sarraf2);
        usdt.approve(address(v.pool), type(uint256).max);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        vm.prank(sarraf2);
        v.sarrafRegistry.evaluate();
        // payee is sarraf's member; give it sarraf2's hawala through a transfer
        address m2 = makeAddr("m2");
        vm.prank(sarraf2);
        v.memberRegistry.addMember(m2);
        vm.prank(sarraf2);
        v.pool.issue(m2, 1_950e6);
        vm.prank(m2);
        v.iou.safeTransferFrom(m2, payee, uint256(uint160(sarraf2)), 1_950e6, "");

        CourierRelay.Authorization memory a = _auth(payer, payee, 100e6, keccak256("cap2"));
        a.validBefore = block.timestamp + 1 days;
        a.validAfter = block.timestamp - 1;
        assertEq(uint8(relay.preflight(a)), uint8(CourierRelay.Preflight.WalletCap));
        bytes memory sig = _sign(payerPk, a);
        vm.expectRevert(bytes("Guard: wallet cap"));
        relay.relay(a, sig);
    }

    function test_certifiedPayee_exemptFromWalletCap() public {
        _issue(payer, 1_000e6); // payer at 2,000
        CourierRelay.Authorization memory a = _auth(payer, sarraf, 2_000e6, keccak256("s"));
        uint256 held = _bal(sarraf);
        relay.relay(a, _sign(payerPk, a));
        assertEq(_bal(sarraf), held + 2_000e6);
    }

    function test_pause_blocksRelay_noteSurvives() public {
        CourierRelay.Authorization memory a = _auth(payer, payee, 10e6, keccak256("p"));
        bytes memory sig = _sign(payerPk, a);
        vm.prank(maintainer);
        v.guard.pause();
        vm.expectRevert(bytes("Guard: paused"));
        relay.relay(a, sig);
        vm.prank(maintainer);
        v.guard.unpause();
        relay.relay(a, sig);
        assertEq(_bal(payee), 10e6);
    }

    function test_constructor_rejectsZero() public {
        vm.expectRevert(bytes("Courier: zero address"));
        new CourierRelay(ICourierIou(address(0)), address(factory));
        vm.expectRevert(bytes("Courier: zero address"));
        new CourierRelay(ICourierIou(address(v.iou)), address(0));
    }
}
