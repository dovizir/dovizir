// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";
import {IouToken} from "../src/IouToken.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";

/// Random toman deals of every flow, steps by every side, time, pauses.
contract TomanHandler is Test {
    TomanEscrow internal e;
    IouToken internal iou;
    ProtocolGuard internal guard;
    address internal maintainer;
    address internal sA;
    address internal cust;
    address internal custA;
    address[3] internal reps;
    address[4] internal judges;
    uint256 internal tidA;
    uint256 internal tidB;
    uint256 internal nonce;
    /// How often the interesting paths ran (checked in afterInvariant).
    uint256 public decided;
    uint256 public disputed;
    uint256 public claimed;
    uint256 public bySilence;
    uint256 public objected; // after silence counted as receipt, before the payout
    /// A part that silence moved the wrong way, or before 3 unpaused days.
    uint256 public wrongOutcome;
    uint256 public early;
    /// A dispute taken after the confirmer confirmed or the hawala was paid,
    /// or from someone with no say; or one refused to someone who had it.
    uint256 public wrongDispute;

    struct Clock {
        bool full; // both hashes, not cash
        uint256 sentAt;
        uint256 ran; // unpaused seconds since
    }

    mapping(uint256 => mapping(uint256 => Clock)) internal clocks;
    /// Confirmed by silence, as this handler saw it happen.
    mapping(uint256 => mapping(uint256 => bool)) internal silent;

    constructor(
        TomanEscrow e_,
        IouToken iou_,
        ProtocolGuard guard_,
        address maintainer_,
        address sA_,
        address cust_,
        address custA_,
        address[3] memory reps_,
        address[4] memory judges_
    ) {
        (e, iou, guard, maintainer, sA, cust, custA) = (e_, iou_, guard_, maintainer_, sA_, cust_, custA_);
        reps = reps_;
        judges = judges_;
        tidA = uint256(uint160(sA_));
        tidB = 0; // set below
    }

    function setTidB(uint256 t) external {
        if (tidB != 0) return;
        tidB = t;
    }

    function _rep(uint256 r) internal view returns (address) {
        return reps[r % 3];
    }

    function _deal(uint256 r) internal view returns (uint256 id, uint256 partId, bool ok) {
        uint256 n = e.dealCount();
        if (n == 0) return (0, 0, false);
        // Mostly the newest deals, where something can still happen.
        id = r % 4 == 0 ? 1 + (r >> 2) % n : n - (r >> 2) % (n < 3 ? n : 3);
        uint256 m = e.partCount(id);
        if (m == 0) return (0, 0, false);
        partId = (r >> 32) % m;
        ok = true;
    }

    function sale(uint256 r, uint8 nParts, uint256 amt) external {
        uint256 n = bound(nParts, 1, 5);
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](n);
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            uint256 a = bound(uint256(keccak256(abi.encode(amt, i))), 1, 50e6);
            address p = (r >> i) & 1 == 0 ? _rep(r + i) : address(0);
            address payee = p != address(0) && (r >> (i + 8)) & 1 == 1 ? p : sA;
            l[i] = TomanEscrow.Leg(a, p, payee);
            sum += a;
        }
        if (iou.balanceOf(cust, tidB) < sum || guard.paused()) return;
        vm.prank(cust);
        iou.safeTransferFrom(cust, address(e), tidB, sum, abi.encode(uint8(1), sA, (r % 2) * 1 days, l));
    }

    function purchase(uint256 r, uint256 amt) external {
        uint256 a = bound(amt, 1, 100e6);
        if (iou.balanceOf(sA, tidA) < a || guard.paused()) return;
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(a, _rep(r), address(0));
        vm.prank(sA);
        iou.safeTransferFrom(sA, address(e), tidA, a, abi.encode(uint8(2), custA, uint256(0), l));
    }

    function floatIn(uint256 r, uint256 amt) external {
        uint256 a = bound(amt, 1, 100e6);
        if (iou.balanceOf(sA, tidA) < a || guard.paused()) return;
        vm.prank(sA);
        iou.safeTransferFrom(sA, address(e), tidA, a, abi.encode(uint8(3), _rep(r), uint256(0), new TomanEscrow.Leg[](0)));
    }

    function floatDeal(uint256 r, uint256 amt) external {
        address rep = _rep(r);
        uint256 left = e.floatOf(sA, rep, tidA);
        if (left == 0) return;
        vm.prank(rep);
        e.openFromFloat(sA, tidA, bound(amt, 1, left), custA, r & 1 == 1);
    }

    function floatOut(uint256 r, uint256 amt) external {
        address rep = _rep(r);
        uint256 left = e.floatOf(sA, rep, tidA);
        if (left == 0 || guard.paused()) return;
        vm.prank(sA);
        e.withdrawFloat(rep, tidA, bound(amt, 1, left));
    }

    function markSent(uint256 r) external {
        (uint256 id, uint256 partId, bool ok) = _deal(r);
        if (!ok) return;
        TomanEscrow.Part memory p = e.partOf(id, partId);
        if (p.state != TomanEscrow.State.Waiting || p.payer == address(0)) return;
        if (block.timestamp >= e.dealOf(id).payBy) return;
        // Half with a tracking code too: silence then counts as receipt.
        bytes32 code = (r >> 80) & 1 == 0 ? bytes32(0) : keccak256(abi.encode("code", ++nonce));
        vm.prank(p.payer);
        e.markSent(id, partId, keccak256(abi.encode(++nonce)), code);
        Clock storage c = clocks[id][partId];
        c.full = code != 0 && !e.dealOf(id).cash;
        c.sentAt = block.timestamp;
    }

    function confirm(uint256 r) external {
        (uint256 id, uint256 partId, bool ok) = _deal(r);
        if (!ok) return;
        TomanEscrow.Part memory p = e.partOf(id, partId);
        if (p.state == TomanEscrow.State.Confirmed || p.state == TomanEscrow.State.Closed) return;
        vm.prank(p.confirmer);
        e.confirm(id, partId);
    }

    function giveBack(uint256 r) external {
        (uint256 id, uint256 partId, bool ok) = _deal(r);
        if (!ok) return;
        TomanEscrow.Part memory p = e.partOf(id, partId);
        if (p.state == TomanEscrow.State.Confirmed || p.state == TomanEscrow.State.Closed) return;
        vm.prank(p.payer == address(0) ? e.dealOf(id).sarraf : p.payer);
        e.returnToOwner(id, partId);
    }

    function dispute(uint256 r) external {
        (uint256 id, uint256 partId, bool ok) = _deal(r);
        if (!ok) return;
        TomanEscrow.Part memory p = e.partOf(id, partId);
        if (p.state == TomanEscrow.State.Waiting && p.payer != address(0) && block.timestamp < e.dealOf(id).payBy) {
            vm.prank(p.payer);
            e.markSent(id, partId, 0, 0);
            clocks[id][partId].sentAt = block.timestamp;
            p.state = TomanEscrow.State.Sent;
        }
        if (p.state == TomanEscrow.State.Waiting) return;
        _tryDispute(id, partId, r >> 64);
    }

    /// The first part counted as received by silence and not paid out yet
    /// (from a random deal on): "not received" still stops it.
    function disputeAfterSilence(uint256 r) external {
        uint256 n = e.dealCount();
        for (uint256 k; k < n; ++k) {
            uint256 id = 1 + (r % n + k) % n;
            uint256 m = e.partCount(id);
            for (uint256 partId; partId < m; ++partId) {
                if (!silent[id][partId] || e.partOf(id, partId).state != TomanEscrow.State.Confirmed) continue;
                _tryDispute(id, partId, r >> 64);
                return;
            }
        }
    }

    /// What the confirmer said itself is final: the first part marked sent in
    /// a deal with more open parts is confirmed, and then someone disputes it.
    function disputeAfterReceived(uint256 r) external {
        uint256 n = e.dealCount();
        for (uint256 k; k < n; ++k) {
            uint256 id = 1 + (r % n + k) % n;
            if (e.dealOf(id).open < 2) continue;
            uint256 m = e.partCount(id);
            for (uint256 partId; partId < m; ++partId) {
                TomanEscrow.Part memory p = e.partOf(id, partId);
                if (p.state != TomanEscrow.State.Sent) continue;
                vm.prank(p.confirmer);
                e.confirm(id, partId);
                _tryDispute(id, partId, r >> 64);
                return;
            }
        }
    }

    /// Someone tries to open a dispute: the payer, the confirmer, the deal's
    /// sarraf or a stranger. It must work exactly for the two sides and the
    /// hawala's owner, while nobody said the toman arrived and it is not paid.
    function _tryDispute(uint256 id, uint256 partId, uint256 r) internal {
        TomanEscrow.Part memory p = e.partOf(id, partId);
        TomanEscrow.Deal memory d = e.dealOf(id);
        address[5] memory who = [p.payer, p.confirmer, p.confirmer, d.sarraf, judges[0]];
        address by = who[r % 5];
        bool hasSay = by == p.payer || by == p.confirmer || by == (d.customerPays ? d.sarraf : d.customer);
        bool counted = p.state == TomanEscrow.State.Confirmed && silent[id][partId];
        bool want = hasSay && (p.state == TomanEscrow.State.Sent || counted);
        vm.prank(by);
        (bool went,) = address(e).call(abi.encodeCall(e.dispute, (id, partId, uint8(1 + (r >> 8) % 4), bytes32(0))));
        if (went != want) ++wrongDispute;
        if (!went) return;
        ++disputed;
        if (counted) ++objected;
        silent[id][partId] = false;
    }

    /// The first part (from a random deal on) whose judge may decide now.
    function decide(uint256 r, uint256 x) external {
        uint256 n = e.dealCount();
        for (uint256 k; k < n; ++k) {
            uint256 id = 1 + (r % n + k) % n;
            uint256 m = e.partCount(id);
            for (uint256 partId; partId < m; ++partId) {
                address j = e.judgeNow(id, partId);
                if (j == address(0)) continue;
                TomanEscrow.Part memory p = e.partOf(id, partId);
                vm.prank(j);
                e.decide(id, partId, bound(x, 0, p.amount), 0);
                ++decided;
                return;
            }
        }
    }

    function settle(uint256 r) external {
        (uint256 id, uint256 partId, bool ok) = _deal(r);
        if (ok) _settle(id, partId);
    }

    /// The first Sent part (from a random deal on) is left until its time, or
    /// until a moment before it, when settling must still be refused.
    function silence(uint256 r) external {
        uint256 n = e.dealCount();
        for (uint256 k; k < n; ++k) {
            uint256 id = 1 + (r % n + k) % n;
            uint256 m = e.partCount(id);
            for (uint256 partId; partId < m; ++partId) {
                if (e.partOf(id, partId).state != TomanEscrow.State.Sent) continue;
                uint256 due = e.dueAt(id, partId);
                if (due > block.timestamp) {
                    if (due > block.timestamp + 1) _advance(due - 1);
                    (bool went,) = address(e).call(abi.encodeCall(e.settle, (id, partId)));
                    if (went) ++early;
                    _advance(due);
                }
                _settle(id, partId);
                return;
            }
        }
    }

    function _settle(uint256 id, uint256 partId) internal {
        uint256 due = e.dueAt(id, partId);
        if (due == 0 || block.timestamp < due) return;
        bool sent = e.partOf(id, partId).state == TomanEscrow.State.Sent;
        e.settle(id, partId);
        if (!sent) return;
        Clock storage c = clocks[id][partId];
        TomanEscrow.State st = e.partOf(id, partId).state;
        bool received = st == TomanEscrow.State.Confirmed || st == TomanEscrow.State.Closed;
        // What silence did, against this handler's own count of unpaused seconds.
        if (received != c.full) ++wrongOutcome;
        if (guard.paused() || (c.sentAt != 0 && c.ran < 3 days)) ++early;
        if (received) {
            ++bySilence;
            silent[id][partId] = true;
        }
    }

    function drawJudges(uint256 r) external {
        vm.roll(block.number + 2);
        uint256 n = e.dealCount();
        for (uint256 k; k < n; ++k) {
            uint256 id = 1 + (r % n + k) % n;
            uint256 m = e.partCount(id);
            for (uint256 partId; partId < m; ++partId) {
                TomanEscrow.Part memory p = e.partOf(id, partId);
                if (p.state != TomanEscrow.State.Disputed || p.drawBlock == 0) continue;
                e.drawJudges(id, partId);
                return;
            }
        }
    }

    function payOut(uint256 r) external {
        uint256 n = e.dealCount();
        if (n == 0) return;
        uint256 id = 1 + r % n;
        TomanEscrow.Deal memory d = e.dealOf(id);
        if (d.open != 0 || d.confirmed == 0) return;
        e.payOut(id);
    }

    function warp(uint256 s) external {
        _advance(block.timestamp + bound(s, 1, 3 days));
    }

    function _advance(uint256 to) internal {
        uint256 from = block.timestamp;
        // Unpaused seconds of this step, counted here without the guard's own sum.
        uint256 until = guard.pausedUntil();
        uint256 ran = until <= from ? to - from : until >= to ? 0 : to - until;
        uint256 n = e.dealCount();
        for (uint256 id = 1; id <= n; ++id) {
            uint256 m = e.partCount(id);
            for (uint256 k; k < m; ++k) if (clocks[id][k].sentAt != 0) clocks[id][k].ran += ran;
        }
        vm.warp(to);
    }

    function togglePause() external {
        if (guard.paused()) {
            vm.prank(maintainer);
            guard.unpause();
        } else if (guard.pausedUntil() == 0 || block.timestamp >= uint256(guard.pausedUntil()) + guard.COOLDOWN()) {
            vm.prank(maintainer);
            guard.pause();
        }
    }

    function claim(uint256 r) external {
        if (guard.paused()) return;
        address[7] memory who = [sA, cust, custA, reps[0], reps[1], reps[2], address(0)];
        address a = who[r % 6];
        uint256 tid = (r >> 8) & 1 == 0 ? tidA : tidB;
        uint256 o = e.owed(a, tid);
        if (o == 0) return;
        vm.prank(a);
        e.claim(tid, o);
        ++claimed;
    }
}

contract TomanEscrowInvariantTest is TomanBase {
    TomanHandler internal h;

    function setUp() public override {
        super.setUp();
        _optIn(3);
        h = new TomanHandler(escrow, iou, guard, maintainer, sA, cust, custA, [rep1, rep2, rep3], j);
        h.setTidB(tidB);
        targetContract(address(h));
    }

    function afterInvariant() public view {
        // Only a sanity print: which paths a run reached.
        console2.log("disputed", h.disputed(), "decided", h.decided());
        console2.log("claimed", h.claimed(), "by silence", h.bySilence());
        console2.log("objected after silence", h.objected());
    }

    function _held(uint256 tid) internal view returns (uint256 sum) {
        uint256 n = escrow.dealCount();
        for (uint256 id = 1; id <= n; ++id) {
            if (escrow.dealOf(id).trancheId != tid) continue;
            uint256 m = escrow.partCount(id);
            for (uint256 k; k < m; ++k) {
                TomanEscrow.Part memory p = escrow.partOf(id, k);
                if (p.state != TomanEscrow.State.Closed) sum += p.amount;
            }
        }
        address[3] memory reps = [rep1, rep2, rep3];
        for (uint256 i; i < 3; ++i) sum += escrow.floatOf(sA, reps[i], tid);
        address[6] memory who = [sA, cust, custA, rep1, rep2, rep3];
        for (uint256 i; i < 6; ++i) sum += escrow.owed(who[i], tid);
    }

    /// The escrow holds, per tranche, exactly the open parts + floats + owed.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_balanceIsOpenPartsFloatsOwed() public view {
        assertEq(iou.balanceOf(address(escrow), tidA), _held(tidA), "tranche A");
        assertEq(iou.balanceOf(address(escrow), tidB), _held(tidB), "tranche B");
    }

    /// The counters match the parts Waiting or Sent, and Confirmed.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_countersMatch() public view {
        uint256 n = escrow.dealCount();
        for (uint256 id = 1; id <= n; ++id) {
            TomanEscrow.Deal memory d = escrow.dealOf(id);
            uint256 m = escrow.partCount(id);
            uint256 open;
            uint256 confirmed;
            for (uint256 k; k < m; ++k) {
                TomanEscrow.State st = escrow.partOf(id, k).state;
                if (st == TomanEscrow.State.Waiting || st == TomanEscrow.State.Sent) ++open;
                if (st == TomanEscrow.State.Confirmed) ++confirmed;
            }
            assertEq(d.open, open, "open");
            assertEq(d.confirmed, confirmed, "confirmed");
        }
    }

    /// Silence releases only after 3 unpaused days, and only a part with both
    /// hashes that is not cash; any other silent part becomes a dispute.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_silenceOnlyAfterTheUnpausedTime() public view {
        assertEq(h.early(), 0, "before its time");
        assertEq(h.wrongOutcome(), 0, "wrong outcome");
    }

    /// "Not received" works until the confirmer confirmed or the hawala was
    /// paid, for the two sides and the hawala's owner, and for nobody else.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_notReceivedUntilSaidOrPaid() public view {
        assertEq(h.wrongDispute(), 0);
    }
}
