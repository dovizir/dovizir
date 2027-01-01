// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SealedBase, Recipient} from "./SealedPay.t.sol";
import {SealedPay} from "../src/SealedPay.sol";
import {IouToken} from "../src/IouToken.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";

/// Two payers, two tranches, recipients that accept, refuse, burn gas or have
/// no recovery words; opens, returns, time, pauses, and calls that should fail.
contract SealedHandler is Test {
    struct P {
        address payer;
        address to;
        uint256 id;
        uint256 amount;
        bytes32 salt;
        bytes32 seal;
    }

    SealedPay internal pay;
    IouToken internal iou;
    ProtocolGuard internal guard;
    address internal maintainer;
    address internal opener;
    address[2] internal payers;
    address[5] public recipients;
    uint256[2] internal ids;

    P[] internal _all;
    uint256 internal nonce;
    uint256 public delivered;
    uint256 public returned;
    /// What ends a payment: its first end, checked never to change.
    mapping(bytes32 => uint256) public endOf;
    /// Every account's books, per tranche, kept here from what should happen.
    mapping(address => mapping(uint256 => uint256)) public expected;

    constructor(
        SealedPay pay_,
        IouToken iou_,
        ProtocolGuard guard_,
        address maintainer_,
        address opener_,
        address[2] memory payers_,
        address[5] memory recipients_,
        uint256[2] memory ids_
    ) {
        (pay, iou, guard, maintainer, opener) = (pay_, iou_, guard_, maintainer_, opener_);
        payers = payers_;
        recipients = recipients_;
        ids = ids_;
        for (uint256 i; i < 2; ++i) {
            for (uint256 k; k < 2; ++k) expected[payers_[i]][ids_[k]] = iou_.balanceOf(payers_[i], ids_[k]);
        }
    }

    function count() external view returns (uint256) {
        return _all.length;
    }

    function at(uint256 i) external view returns (P memory) {
        return _all[i];
    }

    function keyOf(uint256 i) public view returns (bytes32) {
        P memory p = _all[i];
        return pay.keyOf(p.payer, p.id, p.amount, p.seal);
    }

    function send(uint256 r, uint256 amount) external {
        P memory p;
        p.payer = payers[r % 2];
        p.to = recipients[(r >> 8) % 5];
        p.id = ids[(r >> 16) % 2];
        uint256 have = iou.balanceOf(p.payer, p.id);
        if (have == 0 || guard.paused()) return;
        p.amount = bound(amount, 1, have < 2_000e6 ? have : 2_000e6);
        p.salt = bytes32(++nonce);
        p.seal = pay.sealOf(p.payer, p.id, p.amount, p.to, p.salt);
        _all.push(p);
        expected[p.payer][p.id] -= p.amount;
        vm.prank(p.payer);
        iou.safeTransferFrom(p.payer, address(pay), p.id, p.amount, abi.encode(p.seal));
    }

    function _pick(uint256 r) internal view returns (uint256 i, bool ok) {
        uint256 n = _all.length;
        if (n == 0) return (0, false);
        return (n - 1 - r % (n < 6 ? n : 6), true);
    }

    function _settle(uint256 i) internal {
        bytes32 key = keyOf(i);
        uint256 s = pay.stateOf(key);
        P memory p = _all[i];
        assertEq(endOf[key], 0, "ended twice");
        assertTrue(s == 1 || s == 2, "ended");
        endOf[key] = s;
        expected[s == 1 ? p.to : p.payer][p.id] += p.amount;
        if (s == 1) ++delivered;
        else ++returned;
    }

    function open(uint256 r, uint256 gas_) external {
        (uint256 i, bool ok) = _pick(r);
        if (!ok) return;
        P memory p = _all[i];
        gas_ = bound(gas_, 30_000, 600_000);
        (ok,) = address(pay).call{gas: gas_}(abi.encodeCall(pay.open, (p.payer, p.id, p.amount, p.to, p.salt)));
        if (ok) _settle(i);
    }

    /// An attacker who knows everything about a payment and wants it himself.
    function steal(uint256 r, address thief) external {
        (uint256 i, bool ok) = _pick(r);
        if (!ok) return;
        P memory p = _all[i];
        if (thief == p.to) return;
        (ok,) = address(pay).call(abi.encodeCall(pay.open, (p.payer, p.id, p.amount, thief, p.salt)));
        assertFalse(ok, "opened to a third address");
        (ok,) = address(pay).call(abi.encodeCall(pay.refund, (thief, p.id, p.amount, p.seal)));
        assertTrue(!ok || thief == p.payer, "returned to a third address");
        if (ok) _settle(i);
    }

    function refund(uint256 r) external {
        (uint256 i, bool ok) = _pick(r);
        if (!ok) return;
        P memory p = _all[i];
        if ((r >> 32) % 3 == 0) vm.prank(opener);
        (ok,) = address(pay).call(abi.encodeCall(pay.refund, (p.payer, p.id, p.amount, p.seal)));
        if (ok) _settle(i);
    }

    function warp(uint256 s) external {
        vm.warp(block.timestamp + bound(s, 1, 8 minutes));
    }

    function togglePause(uint256 r) external {
        if (guard.paused()) {
            vm.prank(maintainer);
            guard.unpause();
        } else if (
            r % 8 == 0
                && (guard.pausedUntil() == 0 || block.timestamp >= uint256(guard.pausedUntil()) + guard.COOLDOWN())
        ) {
            vm.prank(maintainer);
            guard.pause();
        }
    }
}

contract SealedPayInvariantTest is SealedBase {
    SealedHandler internal h;
    uint256 internal tidB;

    function setUp() public override {
        super.setUp();
        gate.set(sarrafB, true);
        gate.set(memberA2, true);
        _certify(sarrafB);
        _addMember(sarrafB, memberA2);
        tidB = _id(sarrafB);
        vm.prank(sarrafB);
        pool.issue(memberA2, 5_000e6);
        vm.prank(memberA2);
        iou.safeTransferFrom(memberA2, payer, tidB, 2_000e6, "");

        Recipient refuses = new Recipient(pay);
        refuses.set(Recipient.Mode.Refuse, "");
        Recipient burns = new Recipient(pay);
        burns.set(Recipient.Mode.BurnGas, "");
        gate.set(outsider, true);
        // payee (recipient1) has no words: under 1,000 only.
        h = new SealedHandler(
            pay, iou, guard, maintainer, opener, [payer, memberA2],
            [payee, outsider, address(refuses), address(burns), address(new Recipient(pay))], [tid, tidB]
        );
        targetContract(address(h));
    }

    /// Money held == money of the payments still open, per tranche.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_heldIsOpenPayments() public view {
        uint256 a;
        uint256 b;
        for (uint256 i; i < h.count(); ++i) {
            if (pay.stateOf(h.keyOf(i)) <= 2) continue;
            SealedHandler.P memory p = h.at(i);
            if (p.id == tid) a += p.amount;
            else b += p.amount;
        }
        assertEq(iou.balanceOf(address(pay), tid), a, "tranche A");
        assertEq(iou.balanceOf(address(pay), tidB), b, "tranche B");
    }

    /// One end per payment, for good; and nobody has a unit they should not.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_oneEnd_andEveryBalanceExplained() public view {
        for (uint256 i; i < h.count(); ++i) {
            uint256 end = h.endOf(h.keyOf(i));
            uint256 s = pay.stateOf(h.keyOf(i));
            assertTrue(end == 0 ? s > 2 : s == end, "one end");
        }
        for (uint256 k; k < 2; ++k) {
            uint256 id = k == 0 ? tid : tidB;
            assertEq(iou.balanceOf(payer, id), h.expected(payer, id));
            assertEq(iou.balanceOf(memberA2, id), h.expected(memberA2, id));
            for (uint256 i; i < 5; ++i) {
                address r = h.recipients(i);
                assertEq(iou.balanceOf(r, id), h.expected(r, id));
            }
        }
    }

    /// The run really reaches both ends.
    function afterInvariant() public view {
        if (h.count() > 20) assertGt(h.delivered() + h.returned(), 0);
    }
}
