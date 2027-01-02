// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

/// A wallet that needs gas to say whether it has recovery words.
contract HeavyWallet {
    function hasWords() external view returns (bool) {
        uint256 start = gasleft();
        uint256 x;
        while (start - gasleft() < 40_000) x = uint256(keccak256(abi.encode(x)));
        return true;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }
}

/// The holding gate as the recovery module behaves: a question that fails,
/// also for lack of gas, reads as "no words".
contract AskingGate {
    function hasRecoveryWords(address account) external view returns (bool) {
        if (account.code.length == 0) return true;
        try HeavyWallet(account).hasWords() returns (bool yes) {
            return yes;
        } catch {
            return false;
        }
    }
}

/// Silence is receipt: 3 days without an answer release a part that was
/// marked sent with a receipt and a tracking code; the clock stands still
/// while the protocol is paused; "not received" stops it until the hawala is
/// paid out, and when a customer buys the sarraf may say it too.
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
        return _sigOf(pk, id, 0, reason);
    }

    function _sigOf(uint256 pk, uint256 id, uint256 partId, uint8 reason) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, escrow.notReceivedDigest(id, partId, reason));
        return abi.encodePacked(r, s, v);
    }

    /// A large sale in two parts (900 by rep1, 100 by rep2), both paid to the sarraf.
    function _twoParts() internal returns (uint256 id) {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(900e6, rep1, sA);
        l[1] = TomanEscrow.Leg(100e6, rep2, sA);
        id = _sale(l, 7 days);
    }

    /// The same, its first part counted as received by silence; the second not paid yet.
    function _countedBySilence() internal returns (uint256 id) {
        id = _twoParts();
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + W);
        vm.prank(outsider);
        escrow.settle(id, 0);
        _state(id, 0, TomanEscrow.State.Confirmed);
        assertTrue(escrow.partOf(id, 0).silenceReleases, "nobody said so");
    }

    function _refusedDispute(address who, uint256 id, uint256 partId, bytes memory why) internal {
        vm.prank(who);
        vm.expectRevert(why);
        escrow.dispute(id, partId, 1, 0);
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

    function test_signedNotReceived_onePartOnOneChain() public {
        uint256 id = _twoParts();
        _sent(id, 0, rep1);
        _sent(id, 1, rep2);
        bytes memory sig = _sigOf(custPk, id, 0, 1);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 1, 1, sig);
        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 1, sig);
        vm.chainId(chain);
        vm.prank(rep1);
        vm.expectRevert("Toman: not signed");
        escrow.disputeBySignature(id, 0, 1, ""); // empty is the sender's own yes: not the confirmer
        escrow.disputeBySignature(id, 0, 1, sig);
        _state(id, 1, TomanEscrow.State.Sent);
    }

    // ------------------------------------------- until the hawala is paid out

    /// Counted as received, but the hawala still waits here for the deal's
    /// other part: the confirmer may still say "not received".
    function test_countedBySilence_notReceivedStillStopsIt() public {
        uint256 id = _countedBySilence();
        assertEq(_bal(address(escrow), tidB), 1_000e6, "nothing has moved");
        vm.warp(block.timestamp + 3 days);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, keccak256("my bank statement"));
        _state(id, 0, TomanEscrow.State.Disputed);
        assertEq(escrow.partOf(id, 0).disputedAt, block.timestamp);
        assertEq(escrow.dealOf(id).open, 1);
        assertEq(escrow.dealOf(id).confirmed, 0);
        vm.warp(block.timestamp + 1 days);
        escrow.settle(id, 1); // never paid: back to the customer
        assertEq(_bal(sA, tidB), 0, "the disputed part is not paid");
        assertEq(_bal(address(escrow), tidB), 900e6);
        vm.expectRevert("Toman: nothing to pay");
        escrow.payOut(id);
    }

    function test_countedBySilence_signedNotReceivedToo_once() public {
        uint256 id = _countedBySilence();
        bytes memory sig = _sigOf(custPk, id, 0, 4);
        vm.prank(outsider);
        escrow.disputeBySignature(id, 0, 4, sig);
        _state(id, 0, TomanEscrow.State.Disputed);
        vm.prank(cust);
        escrow.confirm(id, 0); // the toman did arrive after all: said, so final
        _state(id, 0, TomanEscrow.State.Confirmed);
        vm.expectRevert("Toman: wrong state");
        escrow.disputeBySignature(id, 0, 4, sig);
    }

    function test_countedBySilence_judgeDividesIt() public {
        _optIn(2);
        uint256 id = _countedBySilence();
        vm.prank(cust);
        escrow.dispute(id, 0, 2, 0);
        _drawJudges(id, 0);
        vm.warp(block.timestamp + 1 days);
        address judge = escrow.judgeNow(id, 0);
        vm.prank(judge);
        escrow.decide(id, 0, 300e6, keccak256("reason"));
        assertEq(_bal(sA, tidB), 300e6);
        vm.prank(cust);
        escrow.confirm(id, 1);
        assertEq(_bal(sA, tidB), 400e6);
        assertEq(_bal(address(escrow), tidB), 0);
    }

    /// What the confirmer said itself is final, whoever asks.
    function test_saidReceived_isFinal() public {
        uint256 id = _twoParts();
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.confirm(id, 0);
        _state(id, 0, TomanEscrow.State.Confirmed);
        assertFalse(escrow.partOf(id, 0).silenceReleases);
        _refusedDispute(cust, id, 0, "Toman: wrong state");
        _refusedDispute(rep1, id, 0, "Toman: wrong state");
        bytes memory sig = _sigOf(custPk, id, 0, 1);
        vm.expectRevert("Toman: wrong state");
        escrow.disputeBySignature(id, 0, 1, sig);
    }

    /// The last open part went into a dispute, so the counted one may be paid
    /// out by anyone: that call and "not received" are first come, first served.
    function test_countedBySilence_payOutOrNotReceived_whicheverIsFirst() public {
        uint256 id = _countedBySilence();
        _sent(id, 1, rep2);
        vm.prank(cust);
        escrow.dispute(id, 1, 1, 0);
        uint256 snap = vm.snapshotState();
        vm.prank(outsider);
        escrow.payOut(id);
        assertEq(_bal(sA, tidB), 900e6);
        _refusedDispute(cust, id, 0, "Toman: wrong state");
        vm.revertToState(snap);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        vm.expectRevert("Toman: nothing to pay");
        escrow.payOut(id);
        assertEq(_bal(sA, tidB), 0);
    }

    // ------------------------------------------------- the owner of the hawala

    /// A customer buys: the sarraf owns the hawala and may stop its release.
    function test_purchase_sarrafMaySayNotReceived() public {
        uint256 id = _floatDeal(false); //              flow 2, from a float
        uint256 id2 = _purchase(300e6, rep2, 1 days); // flow 4
        _refusedDispute(sA, id, 0, "Toman: wrong state"); // not marked sent yet
        _sent(id, 0, custA);
        _sent(id2, 0, custA);
        for (uint256 i; i < 2; ++i) {
            uint256 d = i == 0 ? id : id2;
            _refusedDispute(sB, d, 0, "Toman: not a party");
            _refusedDispute(rep3, d, 0, "Toman: not a party");
            vm.warp(block.timestamp + W); // also after the time, while nobody settled it
            vm.expectEmit(address(escrow));
            emit TomanEscrow.Evidence(d, 0, sA, keccak256(abi.encode("note", d)));
            vm.expectEmit(address(escrow));
            emit TomanEscrow.PartStatus(d, 0, TomanEscrow.State.Disputed, sA, 0);
            vm.expectEmit(address(escrow));
            emit TomanEscrow.Disputed(d, 0, sA, 1, uint64(block.number + 1));
            vm.prank(sA);
            escrow.dispute(d, 0, 1, keccak256(abi.encode("note", d)));
            _state(d, 0, TomanEscrow.State.Disputed);
        }
        assertEq(_bal(custA, tidA), 0);
        // The two sides stay the two sides: the representative may still confirm.
        vm.prank(sA);
        vm.expectRevert("Toman: not the confirmer");
        escrow.confirm(id, 0);
        vm.prank(rep1);
        escrow.confirm(id, 0);
        assertEq(_bal(custA, tidA), 200e6);
    }

    function test_purchase_afterTheRepConfirmed_sarrafIsTooLate() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(100e6, rep1, address(0));
        l[1] = TomanEscrow.Leg(200e6, rep2, address(0));
        uint256 id = _fund(sA, tidA, 300e6, abi.encode(PURCHASE, custA, uint256(7 days), l));
        _sent(id, 0, custA);
        _sent(id, 1, custA);
        vm.prank(rep1);
        escrow.confirm(id, 0);
        _refusedDispute(sA, id, 0, "Toman: wrong state");
        // The other part: counted by silence, paid out with the first at once.
        vm.warp(block.timestamp + W);
        escrow.settle(id, 1);
        _refusedDispute(sA, id, 1, "Toman: wrong state");
        assertEq(_bal(custA, tidA), 300e6);
    }

    function test_purchase_countedBySilence_sarrafStillStopsIt() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(100e6, rep1, address(0));
        l[1] = TomanEscrow.Leg(200e6, rep2, address(0));
        uint256 id = _fund(sA, tidA, 300e6, abi.encode(PURCHASE, custA, uint256(7 days), l));
        _sent(id, 0, custA);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        vm.prank(sA);
        escrow.dispute(id, 0, 1, 0);
        vm.prank(custA);
        escrow.returnToOwner(id, 0); // the customer gives way
        assertEq(_bal(custA, tidA), 0);
        assertEq(_bal(address(escrow), tidA), 200e6);
    }

    /// In a sale the hawala is the customer's: the deal's sarraf has no say.
    function test_sale_sarrafHasNoSay() public {
        uint256 id = _countedBySilence();
        _refusedDispute(sA, id, 0, "Toman: not a party");
        _sent(id, 1, rep2);
        _refusedDispute(sA, id, 1, "Toman: not a party");
        _refusedDispute(sB, id, 1, "Toman: not a party");
    }

    // ------------------------------------------------------- several parts

    /// An open part split off later holds back the whole deal until someone
    /// settles it, too: one call then pays everything.
    function test_splitPart_unsettled_holdsTheDeal_oneCallPays() public {
        uint256 id = _sale(_legs1(1_000e6, address(0), sA), 7 days);
        vm.startPrank(sA);
        escrow.splitPart(id, 0, 1e6);
        escrow.assignPayer(id, 0, rep1);
        escrow.assignPayer(id, 1, rep2);
        vm.stopPrank();
        _sent(id, 0, rep1);
        _sent(id, 1, rep2);
        vm.warp(block.timestamp + W);
        escrow.settle(id, 0);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert("Toman: nothing to pay");
        escrow.payOut(id);
        vm.prank(outsider);
        escrow.settle(id, 1);
        assertEq(_bal(sA, tidB), 1_000e6);
    }

    /// Parts that end in every way (not paid, confirmed, disputed, released by
    /// silence, objected to after it): what goes out is what came in.
    function testFuzz_partsEndingDifferently_addUp(uint256 seed) public {
        uint256 n = 2 + seed % 6;
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](n);
        address[3] memory reps = [rep1, rep2, rep3];
        uint256[] memory way = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            address who = reps[i % 3];
            l[i] = TomanEscrow.Leg(1 + uint256(keccak256(abi.encode(seed, i))) % 500e6, who, i % 2 == 0 ? sA : who);
            way[i] = uint256(keccak256(abi.encode(seed, "way", i))) % 6;
        }
        uint256 id = _sale(l, 7 days);
        uint256 received;
        for (uint256 i; i < n; ++i) {
            if (way[i] == 0) continue; // never marked sent: back to the owner
            vm.prank(l[i].who);
            bytes32 code = way[i] == 1 ? bytes32(0) : keccak256(abi.encode(seed, "code", i));
            escrow.markSent(id, i, keccak256(abi.encode(seed, "receipt", i)), code);
            if (way[i] == 2) {
                vm.prank(cust);
                escrow.confirm(id, i);
            } else if (way[i] == 3) {
                vm.prank(cust);
                escrow.dispute(id, i, 1, 0);
            }
            if (way[i] == 2 || way[i] == 4) received += l[i].amount;
        }
        vm.warp(block.timestamp + W);
        for (uint256 i; i < n; ++i) {
            if (way[i] < 4) continue;
            escrow.settle(id, i);
            if (way[i] == 4) continue;
            if (escrow.partOf(id, i).state == TomanEscrow.State.Closed) {
                received += l[i].amount; // the deal's last open part: paid at once, too late to object
            } else {
                vm.prank(cust);
                escrow.dispute(id, i, 1, 0);
            }
        }
        vm.warp(block.timestamp + 4 days);
        for (uint256 i; i < n; ++i) {
            TomanEscrow.State st = escrow.partOf(id, i).state;
            if (st == TomanEscrow.State.Waiting || st == TomanEscrow.State.Sent) escrow.settle(id, i);
        }
        if (escrow.dealOf(id).confirmed != 0) escrow.payOut(id);
        for (uint256 i; i < n; ++i) {
            if (escrow.partOf(id, i).state == TomanEscrow.State.Disputed) {
                vm.prank(l[i].who);
                escrow.returnToOwner(id, i);
            }
            _state(id, i, TomanEscrow.State.Closed);
        }
        assertEq(_bal(address(escrow), tidB), 0, "nothing left behind");
        assertEq(5_000e6 - _bal(cust, tidB), received, "the seller gave up exactly the received parts");
        uint256 paid = _bal(sA, tidB) + _bal(rep1, tidB) + _bal(rep2, tidB) + _bal(rep3, tidB);
        assertEq(paid, received, "and the payees got them");
        vm.expectRevert("Toman: nothing to pay");
        escrow.payOut(id);
    }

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

    /// Whoever settles chooses the gas, but not so that the payee's hawala is
    /// booked in `owed` instead of delivered: too little reverts.
    function test_settle_withAnyGas_deliversOrReverts() public {
        address payee = address(new HeavyWallet());
        vm.etch(address(gate), address(new AskingGate()).code);
        _addMember(sA, payee);
        _float(rep1, 200e6);
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidA, 200e6, payee, false);
        _sent(id, 0, payee);
        vm.warp(block.timestamp + W);
        uint256 worked;
        for (uint256 g = 60_000; g < 420_000; g += 1_000) {
            uint256 snap = vm.snapshotState();
            vm.cool(address(escrow));
            vm.cool(address(iou));
            (bool ok,) = address(escrow).call{gas: g}(abi.encodeCall(escrow.settle, (id, 0)));
            if (ok) ++worked;
            assertEq(escrow.owed(payee, tidA), 0);
            vm.revertToState(snap);
        }
        assertGt(worked, 0);
    }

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
