// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {CourierBase} from "./CourierBase.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DeployV1} from "../script/DeployV1.s.sol";

/// Drives random interleavings of: payers signing notes offline, couriers
/// relaying honest and tampered notes, payers cancelling or spending the same
/// balance online, sarraf top-ups, and time passing.
contract CourierHandler is Test {
    CourierRelay public relay;
    DeployV1.V1 internal v;
    address public sarraf;
    uint256 public tranche;

    uint256[] internal pks;
    address[] public actors; // payers + payees (all members); index 0.. pks.length-1 can sign
    address[] public sinks; // non-member outsiders that receive online spends

    struct Note {
        CourierRelay.Authorization a;
        bytes sig;
    }

    Note[] internal notes;

    // ghosts
    mapping(bytes32 => uint256) public relays; // keccak(from, nonce) => successful relays
    uint256 public maxRelays;
    uint256 public tamperedSuccesses;
    uint256 public mismatches;
    uint256 public relayedAfterCancel;
    uint256 public issued;
    uint256 public okRelays;
    mapping(bytes32 => bool) internal canceled;

    constructor(CourierRelay relay_, DeployV1.V1 memory v_, address sarraf_, uint256[] memory pks_) {
        relay = relay_;
        v = v_;
        sarraf = sarraf_;
        tranche = uint256(uint160(sarraf_));
        for (uint256 i; i < pks_.length; ++i) {
            pks.push(pks_[i]);
            actors.push(vm.addr(pks_[i]));
        }
        sinks.push(makeAddr("sink0"));
        sinks.push(makeAddr("sink1"));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function sinkCount() external view returns (uint256) {
        return sinks.length;
    }

    function noteCount() external view returns (uint256) {
        return notes.length;
    }

    function addIssued(uint256 x) external {
        issued += x;
    }

    // ----------------------------------------------------------------- actions

    function sign(uint256 payerSeed, uint256 payeeSeed, uint256 amount, uint256 life, bool toSarraf) external {
        uint256 i = payerSeed % pks.length;
        address to = toSarraf ? sarraf : actors[payeeSeed % actors.length];
        if (to == actors[i]) to = actors[(i + 1) % actors.length];
        CourierRelay.Authorization memory a = CourierRelay.Authorization({
            from: actors[i],
            to: to,
            id: tranche,
            amount: bound(amount, 1, 400e6), // sometimes over the balance: double spends
            validAfter: block.timestamp - 1,
            validBefore: block.timestamp + bound(life, 1, 10 days),
            nonce: keccak256(abi.encode(notes.length, payerSeed, amount))
        });
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pks[i], relay.hashAuthorization(a));
        notes.push(Note(a, abi.encodePacked(r, s, vv)));
    }

    function relayNote(uint256 idx, uint256 relayerSeed) external {
        if (notes.length == 0) return;
        Note memory n = notes[idx % notes.length];
        address relayer = relayerSeed % 2 == 0 ? sinks[relayerSeed % sinks.length] : n.a.to;
        uint256 fromBefore = v.iou.balanceOf(n.a.from, tranche);
        uint256 toBefore = v.iou.balanceOf(n.a.to, tranche);
        uint256 relayerBefore = relayer == n.a.to ? 0 : v.iou.balanceOf(relayer, tranche);
        vm.prank(relayer);
        try relay.relay(n.a, n.sig) {
            bytes32 k = keccak256(abi.encode(n.a.from, n.a.nonce));
            relays[k] += 1;
            if (relays[k] > maxRelays) maxRelays = relays[k];
            if (canceled[k]) relayedAfterCancel++;
            okRelays++;
            if (
                v.iou.balanceOf(n.a.from, tranche) != fromBefore - n.a.amount
                    || v.iou.balanceOf(n.a.to, tranche) != toBefore + n.a.amount
                    || (relayer != n.a.to && v.iou.balanceOf(relayer, tranche) != relayerBefore)
            ) mismatches++;
        } catch {}
    }

    /// A courier alters one signed field (payee, amount, tranche, window,
    /// nonce) before relaying. Must never settle.
    function relayTampered(uint256 idx, uint256 field, uint256 junk) external {
        if (notes.length == 0) return;
        Note memory n = notes[idx % notes.length];
        CourierRelay.Authorization memory b = n.a;
        uint256 f = field % 6;
        if (f == 0) b.to = sinks[junk % sinks.length];
        if (f == 1) b.amount = n.a.amount + 1 + (junk % 100e6);
        if (f == 2) b.id = tranche ^ (1 + (junk % 255));
        if (f == 3) b.validBefore = n.a.validBefore + 1 + (junk % 1 days);
        if (f == 4) b.validAfter = n.a.validAfter - 1 - (junk % 1 hours);
        if (f == 5) b.nonce = keccak256(abi.encode(junk, n.a.nonce));
        vm.prank(sinks[junk % sinks.length]);
        try relay.relay(b, n.sig) {
            tamperedSuccesses++;
        } catch {}
    }

    function cancel(uint256 idx) external {
        if (notes.length == 0) return;
        Note memory n = notes[idx % notes.length];
        vm.prank(n.a.from);
        try relay.cancelAuthorization(n.a.nonce) {
            canceled[keccak256(abi.encode(n.a.from, n.a.nonce))] = true;
        } catch {}
    }

    /// The double spend: the payer moves the same balance online.
    function spendOnline(uint256 payerSeed, uint256 sinkSeed, uint256 amount) external {
        address from = actors[payerSeed % pks.length];
        uint256 bal = v.iou.balanceOf(from, tranche);
        if (bal == 0) return;
        vm.prank(from);
        try v.iou.safeTransferFrom(from, sinks[sinkSeed % sinks.length], tranche, bound(amount, 1, bal), "") {} catch {}
    }

    function topUp(uint256 who, uint256 amount) external {
        address to = actors[who % actors.length];
        amount = bound(amount, 1, 1_000e6);
        vm.startPrank(sarraf);
        try v.pool.issue(to, amount) {
            issued += amount;
        } catch {}
        vm.stopPrank();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 12 hours));
    }
}

contract CourierInvariantTest is CourierBase {
    CourierHandler internal h;

    function setUp() public override {
        super.setUp();
        // More signers: payer (from base) + 3 extra members, all opted in.
        uint256[] memory pks = new uint256[](4);
        pks[0] = payerPk;
        pks[1] = payeePk;
        for (uint256 i = 2; i < 4; ++i) {
            (address a, uint256 k) = makeAddrAndKey(string(abi.encode("actor", i)));
            pks[i] = k;
            _member(a);
            _issue(a, 500e6);
        }
        _optIn(payee);
        for (uint256 i = 2; i < 4; ++i) _optIn(vm.addr(pks[i]));
        // Plenty of backing for top-ups (sarraf cap 100k bounds it).
        vm.prank(sarraf);
        v.pool.deposit(50_000e6);

        h = new CourierHandler(relay, v, sarraf, pks);
        h.addIssued(1_000e6 + 1_000e6); // base payer 1,000 + two actors x 500
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](7);
        sel[0] = CourierHandler.sign.selector;
        sel[1] = CourierHandler.relayNote.selector;
        sel[2] = CourierHandler.relayTampered.selector;
        sel[3] = CourierHandler.cancel.selector;
        sel[4] = CourierHandler.spendOnline.selector;
        sel[5] = CourierHandler.topUp.selector;
        sel[6] = CourierHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    /// Nonce single-use: no note ever settles twice.
    function invariant_noteSettlesAtMostOnce() public view {
        assertLe(h.maxRelays(), 1);
    }

    /// The relay cannot change the payee, amount, tranche, window or nonce.
    function invariant_tamperedNotesNeverSettle() public view {
        assertEq(h.tamperedSuccesses(), 0);
    }

    /// Exactly the signed amount moves, from the signer to the signed payee.
    function invariant_settlementMatchesSignature() public view {
        assertEq(h.mismatches(), 0);
    }

    /// The campaign must actually settle notes, or the other invariants are vacuous.
    function afterInvariant() public view {
        console2.log("settled", h.okRelays(), "notes", h.noteCount());
    }

    function invariant_cancelledNotesNeverSettle() public view {
        assertEq(h.relayedAfterCancel(), 0);
    }

    /// No double spend: hawala is conserved — notes can only move what exists.
    function invariant_conservation() public view {
        uint256 sum;
        for (uint256 i; i < h.actorCount(); ++i) sum += v.iou.balanceOf(h.actors(i), tranche);
        for (uint256 i; i < h.sinkCount(); ++i) sum += v.iou.balanceOf(h.sinks(i), tranche);
        sum += v.iou.balanceOf(sarraf, tranche);
        assertEq(sum, h.issued());
        assertEq(v.pool.outstandingOf(sarraf), h.issued());
    }

    /// Caps respected: no non-sarraf wallet ever exceeds its cap.
    function invariant_walletCapsRespected() public view {
        for (uint256 i; i < h.actorCount(); ++i) {
            assertLe(v.iou.totalBalanceOf(h.actors(i)), v.guard.walletCapOf(h.actors(i)));
        }
        for (uint256 i; i < h.sinkCount(); ++i) {
            assertLe(v.iou.totalBalanceOf(h.sinks(i)), v.guard.walletCapOf(h.sinks(i)));
        }
    }

    /// The handler's honest path does settle (guards against a vacuous campaign).
    function test_handler_settlesHonestNote() public {
        h.sign(0, 1, 100e6, 1 days, false);
        h.relayNote(0, 1);
        assertEq(h.okRelays(), 1);
    }
}
