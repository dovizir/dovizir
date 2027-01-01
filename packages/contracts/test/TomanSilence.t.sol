// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

/// Silence is receipt: 3 days without an answer release a part that was
/// marked sent with a receipt and a tracking code; the clock stands still
/// while the protocol is paused; "not received" stops it until the release.
contract TomanSilenceTest is TomanBase {
    uint256 internal constant W = 3 days;

    function _pause() internal {
        vm.prank(maintainer);
        guard.pause();
    }

    function _unpause() internal {
        vm.prank(maintainer);
        guard.unpause();
    }

    function _notDue(uint256 id, uint256 partId) internal {
        vm.expectRevert("Toman: not due");
        escrow.settle(id, partId);
    }

    function _state(uint256 id, uint256 partId, TomanEscrow.State want) internal view {
        assertEq(uint8(escrow.partOf(id, partId).state), uint8(want));
    }

    function _sig(uint256 pk, uint256 id, uint8 reason) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, escrow.notReceivedDigest(id, 0, reason));
        return abi.encodePacked(r, s, v);
    }

    function _floatDeal(bool cash) internal returns (uint256 id) {
        _float(rep1, 500e6);
        vm.prank(rep1);
        id = escrow.openFromFloat(sA, tidA, 200e6, custA, cash);
    }

    // ------------------------------------------------------------- the rule

    function test_release_exactlyAtTheTime_notASecondBefore() public {
        uint256 id = _shopSale(100e6);
        uint256 t = block.timestamp;
        _sent(id, 0, rep1);
        assertEq(escrow.dueAt(id, 0), t + W);
        assertTrue(escrow.partOf(id, 0).silenceReleases);
        vm.warp(t + W - 1);
        _notDue(id, 0);
        vm.warp(t + W);
        vm.expectEmit(address(escrow));
        emit TomanEscrow.ReceivedBySilence(id, 0);
        vm.prank(outsider); // anyone, paying their own gas
        escrow.settle(id, 0);
        assertEq(_bal(sA, tidB), 100e6);
        _notDue(id, 0); // once
    }

    function test_silentRep_releasesToTheCustomer() public {
        uint256 id = _floatDeal(false);
        _sent(id, 0, custA);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        assertEq(_bal(custA, tidA), 200e6);
    }

    function test_missingReceiptOrCode_silenceDisputes() public {
        for (uint256 k; k < 3; ++k) {
            uint256 id = _shopSale(10e6);
            bytes32 receipt = k == 1 ? keccak256(abi.encode("r", k)) : bytes32(0);
            bytes32 code = k == 2 ? keccak256(abi.encode("c", k)) : bytes32(0);
            vm.prank(rep1);
            escrow.markSent(id, 0, receipt, code);
            assertFalse(escrow.partOf(id, 0).silenceReleases);
            vm.warp(block.timestamp + W);
            escrow.settle(id, 0);
            _state(id, 0, TomanEscrow.State.Disputed);
            assertEq(escrow.partOf(id, 0).reason, 0);
        }
        assertEq(_bal(sA, tidB), 0);
    }

    /// A customer who paid "in cash" cannot make up two hashes to have the
    /// representative's silence release the hawala.
    function test_cashDeal_withHashes_silenceStillDisputes() public {
        uint256 id = _floatDeal(true);
        assertTrue(escrow.dealOf(id).cash);
        _sent(id, 0, custA);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        _state(id, 0, TomanEscrow.State.Disputed);
        assertEq(_bal(custA, tidA), 0);
    }

    // --------------------------------------------------------- the clock

    function test_cannotMarkAgain_orLate() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        uint256 due = escrow.dueAt(id, 0);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(rep1);
        vm.expectRevert("Toman: too late");
        escrow.markSent(id, 0, keccak256("again"), keccak256("again2"));
        assertEq(escrow.dueAt(id, 0), due);
        uint256 id2 = _sale(_legs1(50e6, rep1, sA), 1 days);
        _sent(id2, 0, rep1);
        vm.prank(rep1);
        vm.expectRevert("Toman: wrong state");
        escrow.markSent(id2, 0, keccak256("again"), keccak256("again2"));
        uint256 id3 = _shopSale(10e6);
        vm.warp(block.timestamp + 15 minutes);
        vm.prank(rep1);
        vm.expectRevert("Toman: too late");
        escrow.markSent(id3, 0, keccak256("late"), keccak256("late2"));
    }

    function test_markedLast_stillTheWholeTime() public {
        uint256 id = _shopSale(100e6);
        vm.warp(block.timestamp + 15 minutes - 1);
        _sent(id, 0, rep1);
        assertEq(escrow.dueAt(id, 0), block.timestamp + W);
    }

    // ------------------------------------------------------------- pauses

    function test_pause_aMomentBeforeTheDeadline_stopsTheClock() public {
        uint256 id = _shopSale(100e6);
        uint256 t = block.timestamp;
        _sent(id, 0, rep1);
        vm.warp(t + W - 10);
        _pause();
        assertEq(escrow.dueAt(id, 0), t + W + 72 hours);
        vm.warp(t + W);
        _notDue(id, 0);
        vm.warp(t + W + 5 hours);
        // The receiver can answer during the pause.
        uint256 snap = vm.snapshotState();
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        vm.revertToState(snap);
        _unpause(); // early: the last 10 seconds run from here
        assertEq(escrow.dueAt(id, 0), block.timestamp + 10);
        _notDue(id, 0);
        vm.warp(block.timestamp + 10);
        escrow.settle(id, 0);
        assertEq(_bal(sA, tidB), 100e6);
    }

    function test_pause_startsAfterTheDeadline_noReleaseUntilItEnds() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + W + 30 days); // nobody settled
        _pause();
        _notDue(id, 0);
        assertEq(escrow.dueAt(id, 0), guard.pausedUntil());
        vm.warp(guard.pausedUntil());
        escrow.settle(id, 0);
        assertEq(_bal(sA, tidB), 100e6);
    }

    function test_markedDuringAPause_fullTimeAfterIt() public {
        uint256 id = _shopSale(100e6);
        _pause();
        vm.warp(block.timestamp + 5 minutes);
        _sent(id, 0, rep1);
        assertEq(escrow.dueAt(id, 0), uint256(guard.pausedUntil()) + W);
        vm.warp(guard.pausedUntil());
        assertEq(escrow.dueAt(id, 0), block.timestamp + W);
    }

    function test_repeatedPauses_allSubtracted() public {
        // Two pauses before, one during: only the one during counts.
        for (uint256 i; i < 2; ++i) {
            _pause();
            vm.warp(block.timestamp + 1 days + i * 1 hours);
            _unpause();
            vm.warp(block.timestamp + 7 days);
        }
        assertEq(guard.pausedSeconds(), 2 days + 1 hours);
        uint256 id = _shopSale(100e6);
        uint256 t = block.timestamp;
        _sent(id, 0, rep1);
        vm.warp(t + 1 days);
        _pause();
        vm.warp(t + 1 days + 2 hours);
        _unpause();
        assertEq(escrow.dueAt(id, 0), t + W + 2 hours);
        // Left unsettled through another pause: that one's time is added too.
        vm.warp(block.timestamp + 7 days);
        _pause();
        vm.warp(block.timestamp + 3 hours);
        _unpause();
        assertEq(escrow.dueAt(id, 0), t + W + 5 hours);
        escrow.settle(id, 0);
        _state(id, 0, TomanEscrow.State.Closed);
    }

    /// Any run of pauses and gaps: due exactly when 3 unpaused days have passed.
    function testFuzz_clock_countsOnlyUnpausedTime(uint256 seed, uint8 steps) public {
        uint256 id = _shopSale(100e6);
        if (seed & 1 == 1) _pause();
        _sent(id, 0, rep1);
        uint256 ran;
        for (uint256 i; i < uint256(steps) % 12; ++i) {
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 dt = seed % 2 days;
            uint256 now_ = block.timestamp;
            uint256 until = guard.pausedUntil();
            ran += until <= now_ ? dt : until >= now_ + dt ? 0 : now_ + dt - until;
            vm.warp(now_ + dt);
            if (guard.paused()) {
                if ((seed >> 128) & 1 == 1) _unpause();
            } else if (until == 0 || block.timestamp >= until + 7 days) {
                _pause();
            }
            bool due = block.timestamp >= escrow.dueAt(id, 0);
            assertEq(due, ran >= W && !guard.paused(), "due");
            if (!due) _notDue(id, 0);
        }
    }

    // --------------------------------------------------------- "not received"

    function test_notReceived_afterTheTime_stillWins_ifFirst() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + W + 1 hours);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        // The release in the same block comes second: the part is in a dispute.
        _notDue(id, 0);
        assertEq(_bal(sA, tidB), 0);
    }

    function test_notReceived_afterTheRelease_tooLate() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        vm.prank(cust);
        vm.expectRevert("Toman: wrong state");
        escrow.dispute(id, 0, 1, 0);
        bytes memory sig = _sig(custPk, id, 1);
        vm.expectRevert("Toman: wrong state");
        escrow.disputeBySignature(id, 0, 1, sig);
    }

    function test_signedNotReceived_sentByAnyone() public {
        uint256 id = _shopSale(100e6);
        bytes memory sig = _sig(custPk, id, 4);
        vm.expectRevert("Toman: wrong state"); // not marked sent yet
        escrow.disputeBySignature(id, 0, 4, sig);
        _sent(id, 0, rep1);
        vm.recordLogs();
        vm.prank(outsider);
        escrow.disputeBySignature(id, 0, 4, sig);
        _state(id, 0, TomanEscrow.State.Disputed);
        assertEq(escrow.partOf(id, 0).reason, 4);
        // The events name the confirmer, not the sender.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertEq(address(uint160(uint256(logs[i].topics[2]))), cust);
        }
        vm.expectRevert("Toman: wrong state"); // once
        escrow.disputeBySignature(id, 0, 4, sig);
    }

    function test_signedNotReceived_onlyTheConfirmers_forThisPartAndReason() public {
        uint256 id = _shopSale(100e6);
        uint256 id2 = _shopSale(100e6);
        _sent(id, 0, rep1);
        _sent(id2, 0, rep1);
        bytes memory byPayer = _sig(rep1Pk, id, 1);
        bytes memory other = _sig(custPk, id2, 1);
        bytes memory good = _sig(custPk, id, 1);
        vm.startPrank(outsider);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 1, byPayer);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 1, other);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 2, good);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 1, "");
        vm.expectRevert("Toman: reason");
        escrow.disputeBySignature(id, 0, 0, good);
        vm.stopPrank();
    }

    // ------------------------------------------------------- several parts

    function test_severalParts_eachItsOwnClock_paidTogether() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](3);
        l[0] = TomanEscrow.Leg(10e6, rep1, sA);
        l[1] = TomanEscrow.Leg(20e6, rep2, sA);
        l[2] = TomanEscrow.Leg(30e6, rep3, sA);
        uint256 id = _sale(l, 5 days);
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + 1 days);
        _sent(id, 1, rep2);
        vm.warp(block.timestamp + 2 days);
        escrow.settle(id, 0);
        _state(id, 0, TomanEscrow.State.Confirmed);
        assertEq(_bal(sA, tidB), 0, "waits for the other parts, as a confirmed one does");
        _notDue(id, 1);
        vm.prank(cust);
        escrow.dispute(id, 1, 1, 0); // stops only its own part
        vm.warp(block.timestamp + 2 days);
        escrow.settle(id, 2); // never paid: back to the customer
        _state(id, 0, TomanEscrow.State.Closed);
        assertEq(_bal(sA, tidB), 10e6);
        assertEq(_bal(address(escrow), tidB), 20e6, "the disputed part stays");
    }

    // ---------------------------------------------- a payee that cannot take it

    function test_payeeCannotReceive_bookedForIt() public {
        gate.set(custA, false);
        uint256 id = _purchase(1_500e6, rep1, 0);
        _sent(id, 0, custA);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        _state(id, 0, TomanEscrow.State.Closed);
        assertEq(escrow.owed(custA, tidA), 1_500e6);
    }
}
