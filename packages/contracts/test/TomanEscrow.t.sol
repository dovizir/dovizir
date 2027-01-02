// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {ArmBase} from "./ArmBase.sol";
import {WordsGate} from "./ShopEscrow.t.sol";
import {TomanEscrow, ITomanIou, ITomanMembers, ITomanSarrafs} from "../src/TomanEscrow.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";

/// An ERC-1271 account that accepts exactly one digest.
contract OneDigestWallet {
    bytes32 public ok;

    function set(bytes32 d) external {
        ok = d;
    }

    function isValidSignature(bytes32 h, bytes calldata) external view returns (bytes4) {
        return h == ok ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }
}

abstract contract TomanBase is ArmBase {
    TomanEscrow internal escrow;
    WordsGate internal gate;
    ProtocolGuard internal guard;
    address internal maintainer = makeAddr("maintainer");

    // sA: the deal's sarraf; sB: the customer's own sarraf; j1..j4 may judge.
    address internal sA;
    address internal sB;
    address[4] internal j;
    address internal rep1;
    address internal rep2;
    address internal rep3;
    uint256 internal rep1Pk;
    address internal cust; //  member of sB: sells sB hawala
    uint256 internal custPk;
    address internal custA; // member of sA: buys sA's own hawala
    uint256 internal tidA;
    uint256 internal tidB;

    uint8 internal constant SALE = 1;
    uint8 internal constant PURCHASE = 2;
    uint8 internal constant FLOAT = 3;

    function setUp() public virtual override {
        super.setUp();
        gate = new WordsGate();
        guard = new ProtocolGuard(maintainer, sarrafRegistry, type(uint256).max, type(uint256).max);
        escrow = new TomanEscrow(
            ITomanIou(address(iou)), ITomanMembers(address(registry)), ITomanSarrafs(address(sarrafRegistry))
        );
        address[] memory exempt = new address[](1);
        exempt[0] = address(escrow);
        iou.initHoldingGate(address(gate), exempt);
        iou.initGuard(address(guard));
        pool.initHandOutEscrow(address(escrow));

        sA = sarrafA;
        sB = sarrafB;
        for (uint256 i; i < 4; ++i) j[i] = makeAddr(string.concat("judge", vm.toString(i)));
        address[] memory all = new address[](6);
        all[0] = sA;
        all[1] = sB;
        for (uint256 i; i < 4; ++i) all[2 + i] = j[i];
        _certifyAll(all);

        (rep1, rep1Pk) = makeAddrAndKey("rep1");
        rep2 = makeAddr("rep2");
        rep3 = makeAddr("rep3");
        (cust, custPk) = makeAddrAndKey("cust");
        custA = makeAddr("custA");
        _addMember(sA, rep1);
        _addMember(sA, rep2);
        _addMember(sA, rep3);
        _addMember(sA, custA);
        _addMember(sB, cust);
        tidA = _id(sA);
        tidB = _id(sB);
        address[8] memory words = [sA, sB, rep1, rep2, rep3, cust, custA, outsider];
        for (uint256 i; i < 8; ++i) gate.set(words[i], true);
        for (uint256 i; i < 4; ++i) gate.set(j[i], true);
        vm.prank(sB);
        pool.issue(cust, 5_000e6);
    }

    function _certifyAll(address[] memory s) internal {
        for (uint256 i; i < s.length; ++i) {
            gate.set(s[i], true);
            _deposit(s[i], 100_000e6);
        }
        vm.warp(block.timestamp + 7 days);
        for (uint256 i; i < s.length; ++i) {
            vm.prank(s[i]);
            Business.evaluate(sarrafRegistry);
            assertTrue(sarrafRegistry.isCertified(s[i]), "certify");
        }
    }

    function _optIn(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            vm.prank(j[i]);
            escrow.setJudging(true);
        }
    }

    // ------------------------------------------------------------- funding

    function _legs1(uint256 amount, address who, address payee)
        internal
        pure
        returns (TomanEscrow.Leg[] memory l)
    {
        l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(amount, who, payee);
    }

    function _fund(address from, uint256 tid, uint256 amount, bytes memory data) internal returns (uint256) {
        vm.prank(from);
        iou.safeTransferFrom(from, address(escrow), tid, amount, data);
        return escrow.dealCount();
    }

    /// Flow 1 / 3: `cust` sells; legs paid by reps.
    function _sale(TomanEscrow.Leg[] memory legs, uint256 finish) internal returns (uint256 id) {
        uint256 sum;
        for (uint256 i; i < legs.length; ++i) sum += legs[i].amount;
        id = _fund(cust, tidB, sum, abi.encode(SALE, sA, finish, legs));
    }

    /// The simple shop sale: 100 to sA, paid by rep1, 15 minutes.
    function _shopSale(uint256 amount) internal returns (uint256) {
        return _sale(_legs1(amount, rep1, sA), 0);
    }

    /// Flow 4: sA sells its own hawala to its member custA, confirmed by `confirmer`.
    function _purchase(uint256 amount, address confirmer, uint256 finish) internal returns (uint256) {
        return _fund(sA, tidA, amount, abi.encode(PURCHASE, custA, finish, _legs1(amount, confirmer, address(0))));
    }

    function _float(address rep, uint256 amount) internal {
        _fund(sA, tidA, amount, abi.encode(FLOAT, rep, uint256(0), new TomanEscrow.Leg[](0)));
    }

    function _sent(uint256 id, uint256 partId, address payer) internal {
        vm.prank(payer);
        escrow.markSent(id, partId, keccak256(abi.encode("receipt", id, partId)), keccak256(abi.encode("code", id, partId)));
    }

    /// A shop sale, sent, then disputed by the customer.
    function _disputed(uint256 amount) internal returns (uint256 id) {
        id = _shopSale(amount);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, keccak256(abi.encode("statement", id)));
        _drawJudges(id, 0);
    }

    /// Two blocks on, anyone draws from the committed block's hash.
    function _drawJudges(uint256 id, uint256 partId) internal {
        vm.roll(block.number + 2);
        vm.prank(outsider);
        escrow.drawJudges(id, partId);
    }

    // --------------------------------------------------------------- views

    function _state(uint256 id, uint256 partId) internal view returns (TomanEscrow.State) {
        return escrow.partOf(id, partId).state;
    }

    function _is(uint256 id, uint256 partId, TomanEscrow.State st) internal view {
        assertEq(uint256(_state(id, partId)), uint256(st), "state");
    }

    function _bal(address a, uint256 tid) internal view returns (uint256) {
        return iou.balanceOf(a, tid);
    }

    function _sig(uint256 pk, uint256 id, uint256 partId, uint256 toPayee) internal view returns (bytes memory) {
        return _sign(pk, _digest(id, partId, toPayee));
    }

    /// The EIP-712 digest, built here (no call: a call would use up a prank).
    function _digest(uint256 id, uint256 partId, uint256 toPayee) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Dovizir TomanEscrow"),
                keccak256("1"),
                block.chainid,
                address(escrow)
            )
        );
        bytes32 h = keccak256(
            abi.encode(keccak256("Split(uint256 dealId,uint256 partId,uint256 toPayee)"), id, partId, toPayee)
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, h));
    }
}

contract TomanEscrowTest is TomanBase {
    // =========================================================== flow 1: sale

    function test_flow1_saleAtRep_ownTomanPart_paidTogether() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(30e6, rep1, sA); // from the sarraf's toman
        l[1] = TomanEscrow.Leg(20e6, rep1, rep1); // the shop's own toman
        uint256 id = _sale(l, 0);
        assertEq(escrow.dealOf(id).payBy, block.timestamp + 15 minutes);
        uint256[] memory both = new uint256[](2);
        both[1] = 1;
        vm.prank(rep1);
        escrow.markSentMany(id, both, keccak256("img"), keccak256("code"));
        _is(id, 0, TomanEscrow.State.Sent);
        uint256 sABal = _bal(sA, tidB);
        vm.prank(cust);
        escrow.confirm(id, 0);
        _is(id, 0, TomanEscrow.State.Confirmed);
        assertEq(_bal(sA, tidB), sABal, "not before the other part");
        vm.prank(cust);
        escrow.confirm(id, 1);
        _is(id, 0, TomanEscrow.State.Closed);
        _is(id, 1, TomanEscrow.State.Closed);
        assertEq(_bal(sA, tidB), sABal + 30e6, "sarraf");
        assertEq(_bal(rep1, tidB), 20e6, "rep's own part");
        assertEq(_bal(address(escrow), tidB), 0);
    }

    function test_flow1_notSentIn15Minutes_customerTakesItBack() public {
        uint256 id = _shopSale(100e6);
        vm.warp(block.timestamp + 15 minutes - 1);
        vm.expectRevert("Toman: not due");
        escrow.settle(id, 0);
        vm.prank(cust);
        vm.expectRevert("Toman: not the payer");
        escrow.returnToOwner(id, 0);
        vm.warp(block.timestamp + 1);
        vm.prank(rep1);
        vm.expectRevert("Toman: too late");
        escrow.markSent(id, 0, 0, 0);
        vm.prank(outsider);
        escrow.settle(id, 0);
        _is(id, 0, TomanEscrow.State.Closed);
        assertEq(_bal(cust, tidB), 5_000e6);
    }

    function test_noTakeBackWhileSent() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert("Toman: not due");
        escrow.settle(id, 0);
        vm.prank(cust);
        vm.expectRevert("Toman: not the payer");
        escrow.returnToOwner(id, 0);
        assertEq(_bal(cust, tidB), 4_900e6);
    }

    function test_silenceAfterSent_isReceipt_released() public {
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        uint256 sABal = _bal(sA, tidB);
        vm.warp(block.timestamp + 3 days);
        vm.prank(outsider);
        escrow.settle(id, 0);
        _is(id, 0, TomanEscrow.State.Closed);
        assertEq(_bal(sA, tidB), sABal + 100e6, "released to the payee");
        assertEq(_bal(address(escrow), tidB), 0);
    }

    function test_onlyThePayerMarksSent_onlyTheConfirmerConfirms() public {
        uint256 id = _shopSale(100e6);
        vm.prank(rep2);
        vm.expectRevert("Toman: not the payer");
        escrow.markSent(id, 0, 0, 0);
        vm.prank(rep1);
        vm.expectRevert("Toman: not the confirmer");
        escrow.confirm(id, 0);
    }

    function test_payerGivesWay_beforeSending() public {
        uint256 id = _shopSale(100e6);
        vm.prank(rep1);
        escrow.returnToOwner(id, 0);
        assertEq(_bal(cust, tidB), 5_000e6);
        vm.prank(cust);
        vm.expectRevert("Toman: wrong state");
        escrow.confirm(id, 0);
    }

    function test_confirmerGivesWay_fromWaiting() public {
        uint256 id = _shopSale(100e6);
        vm.prank(cust);
        escrow.confirm(id, 0);
        assertEq(_bal(sA, tidB), 100e6);
    }

    // ========================================================= evidence reuse

    function test_evidenceReuse_refusedContractWide() public {
        uint256 a = _shopSale(100e6);
        uint256 b = _shopSale(100e6);
        vm.prank(rep1);
        escrow.markSent(a, 0, keccak256("img"), keccak256("code"));
        vm.startPrank(rep1);
        vm.expectRevert("Toman: evidence already used");
        escrow.markSent(b, 0, keccak256("img"), keccak256("other"));
        vm.expectRevert("Toman: evidence already used");
        escrow.markSent(b, 0, keccak256("other"), keccak256("code"));
        escrow.markSent(b, 0, keccak256("img2"), keccak256("code2"));
        vm.stopPrank();
        // Nor in a dispute.
        vm.prank(cust);
        vm.expectRevert("Toman: evidence already used");
        escrow.dispute(a, 0, 4, keccak256("img2"));
        assertTrue(escrow.usedEvidence(keccak256("code")));
    }

    function test_sameReceiptHashTwiceInOneCall_refused() public {
        uint256 id = _shopSale(100e6);
        vm.prank(rep1);
        vm.expectRevert("Toman: evidence already used");
        escrow.markSent(id, 0, keccak256("x"), keccak256("x"));
    }

    // ========================================================== flow 2: float

    function test_flow2_float_reserve_confirm() public {
        _float(rep1, 500e6);
        assertEq(escrow.floatOf(sA, rep1, tidA), 500e6);
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidA, 200e6, custA, false);
        assertEq(escrow.floatOf(sA, rep1, tidA), 300e6, "reserved");
        vm.prank(sA);
        vm.expectRevert("Toman: not in the float");
        escrow.withdrawFloat(rep1, tidA, 301e6);
        // The rep's word is enough.
        vm.prank(rep1);
        escrow.confirm(id, 0);
        assertEq(_bal(custA, tidA), 200e6);
        assertEq(escrow.floatOf(sA, rep1, tidA), 300e6);
    }

    function test_flow2_reservationExpires_backToTheFloat_thenWithdrawn() public {
        _float(rep1, 500e6);
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidA, 200e6, custA, false);
        vm.warp(block.timestamp + 15 minutes);
        escrow.settle(id, 0);
        assertEq(escrow.floatOf(sA, rep1, tidA), 500e6);
        uint256 before = _bal(sA, tidA);
        vm.prank(sA);
        escrow.withdrawFloat(rep1, tidA, 500e6);
        assertEq(_bal(sA, tidA), before + 500e6);
        assertEq(_bal(address(escrow), tidA), 0);
    }

    function test_flow2_customerPaid_noCode_repSilent_disputeAfter3Days() public {
        _optIn(4);
        _float(rep1, 500e6);
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidA, 200e6, custA, false);
        vm.prank(custA);
        escrow.markSent(id, 0, keccak256("card-receipt"), 0);
        vm.warp(block.timestamp + 15 minutes);
        vm.expectRevert("Toman: not due");
        escrow.settle(id, 0); // stays reserved
        vm.warp(block.timestamp + 3 days);
        escrow.settle(id, 0);
        _is(id, 0, TomanEscrow.State.Disputed);
        assertEq(escrow.floatOf(sA, rep1, tidA), 300e6);
    }

    function test_flow2_ownHawala_onlyToTheSarrafsMembers() public {
        _float(rep1, 500e6);
        vm.prank(rep1);
        vm.expectRevert("Toman: not your member");
        escrow.openFromFloat(sA, tidA, 100e6, cust, false);
        vm.prank(rep2);
        vm.expectRevert("Toman: float too small");
        escrow.openFromFloat(sA, tidA, 100e6, custA, false);
    }

    function test_flow2_paidBackToFloat_whenCustomerGivesWay() public {
        _float(rep1, 500e6);
        vm.prank(rep1);
        uint256 id = escrow.openFromFloat(sA, tidA, 200e6, custA, false);
        vm.prank(custA);
        escrow.returnToOwner(id, 0);
        assertEq(escrow.floatOf(sA, rep1, tidA), 500e6);
    }

    function test_float_onlyFromACertifiedSarraf_andNotOwnHawalaSale() public {
        // A sarraf's own hawala cannot be sold through the escrow (to non-members).
        vm.prank(sA);
        vm.expectRevert("Toman: not your member");
        iou.safeTransferFrom(sA, address(escrow), tidA, 10e6, abi.encode(SALE, sB, uint256(0), _legs1(10e6, rep1, sB)));
        // Nor issued straight in without a deal.
        vm.prank(sA);
        vm.expectRevert();
        pool.issue(address(escrow), 1e6);
    }

    // ================================================ flow 3: large sale, 5/7

    function test_flow3_partialDelivery_fiveOfSeven() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](7);
        for (uint256 i; i < 7; ++i) l[i] = TomanEscrow.Leg(100e6, i % 2 == 0 ? rep1 : rep2, sA);
        uint256 id = _sale(l, 5 days);
        for (uint256 i; i < 5; ++i) {
            _sent(id, i, l[i].who);
            vm.prank(cust);
            escrow.confirm(id, i);
        }
        assertEq(_bal(sA, tidB), 0, "waits for the rest");
        vm.warp(block.timestamp + 5 days);
        escrow.settle(id, 5);
        assertEq(_bal(sA, tidB), 0, "one part still waiting");
        escrow.settle(id, 6);
        assertEq(_bal(sA, tidB), 500e6, "5/7 to the sarraf");
        assertEq(_bal(cust, tidB), 5_000e6 - 500e6, "2/7 back");
        assertEq(_bal(address(escrow), tidB), 0);
    }

    function test_flow3_assignAndSplit_bySarrafOnly() public {
        uint256 id = _sale(_legs1(700e6, address(0), sA), 5 days);
        vm.prank(rep1);
        vm.expectRevert("Toman: not the sarraf");
        escrow.splitPart(id, 0, 300e6);
        vm.startPrank(sA);
        escrow.splitPart(id, 0, 300e6);
        escrow.assignPayer(id, 0, rep1);
        escrow.assignPayer(id, 1, rep2);
        vm.expectRevert("Toman: cannot split");
        escrow.splitPart(id, 0, 1e6); // assigned
        vm.expectRevert("Toman: bad payer");
        escrow.assignPayer(id, 1, cust);
        escrow.assignPayer(id, 1, rep3); // rep2 declined
        vm.stopPrank();
        assertEq(escrow.partOf(id, 0).amount, 400e6);
        assertEq(escrow.partOf(id, 1).amount, 300e6);
        _sent(id, 0, rep1);
        vm.prank(sA);
        vm.expectRevert("Toman: wrong state");
        escrow.assignPayer(id, 0, rep2); // never once sent
        vm.prank(rep2);
        vm.expectRevert("Toman: not the payer");
        escrow.markSent(id, 1, 0, 0);
        _sent(id, 1, rep3);
        vm.startPrank(cust);
        escrow.confirm(id, 0);
        escrow.confirm(id, 1);
        vm.stopPrank();
        assertEq(_bal(sA, tidB), 700e6);
    }

    function test_flow3_finishTimeCapped() public {
        TomanEscrow.Leg[] memory l = _legs1(1e6, rep1, sA);
        vm.prank(cust);
        vm.expectRevert("Toman: finish time");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(7 days + 1), l));
        vm.prank(cust);
        vm.expectRevert("Toman: finish time");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(14 minutes), l));
        uint256 id = _sale(l, 7 days);
        assertEq(escrow.dealOf(id).payBy, block.timestamp + 7 days);
    }

    function test_fund_badShapesRefused() public {
        vm.startPrank(cust);
        vm.expectRevert("Toman: parts do not add up");
        iou.safeTransferFrom(cust, address(escrow), tidB, 2e6, abi.encode(SALE, sA, uint256(0), _legs1(1e6, rep1, sA)));
        vm.expectRevert("Toman: bad payee");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(0), _legs1(1e6, rep1, rep2)));
        vm.expectRevert("Toman: bad payer");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(0), _legs1(1e6, cust, sA)));
        vm.expectRevert("Toman: sarraf not certified");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, rep1, uint256(0), _legs1(1e6, rep2, rep1)));
        vm.expectRevert("Toman: parts");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(0), new TomanEscrow.Leg[](0)));
        vm.expectRevert("Toman: unknown kind");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(uint8(9), sA, uint256(0), _legs1(1e6, rep1, sA)));
        vm.expectRevert("Toman: not a deal");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, "");
        vm.stopPrank();
    }

    // ===================================================== flow 4: purchase

    function test_flow4_largePurchase_repsConfirm() public {
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(600e6, rep1, address(0));
        l[1] = TomanEscrow.Leg(400e6, sA, address(0)); // the sarraf's own account
        uint256 id = _fund(sA, tidA, 1_000e6, abi.encode(PURCHASE, custA, uint256(2 days), l));
        _sent(id, 0, custA);
        _sent(id, 1, custA);
        vm.prank(rep1);
        escrow.confirm(id, 0);
        assertEq(_bal(custA, tidA), 0);
        vm.prank(sA);
        escrow.confirm(id, 1);
        assertEq(_bal(custA, tidA), 1_000e6);
    }

    function test_flow4_unpaidPart_backToTheSarraf() public {
        uint256 before = _bal(sA, tidA);
        uint256 id = _purchase(300e6, rep1, 1 days);
        vm.warp(block.timestamp + 1 days);
        escrow.settle(id, 0);
        assertEq(_bal(sA, tidA), before);
    }

    function test_flow4_ownHawala_toNonMember_refused() public {
        vm.prank(sA);
        vm.expectRevert("Toman: not your member");
        iou.safeTransferFrom(sA, address(escrow), tidA, 1e6, abi.encode(PURCHASE, cust, uint256(0), _legs1(1e6, rep1, address(0))));
        // Other hawala the sarraf holds may go to anyone.
        vm.prank(cust);
        iou.safeTransferFrom(cust, sA, tidB, 10e6, "");
        _fund(sA, tidB, 10e6, abi.encode(PURCHASE, cust, uint256(0), _legs1(10e6, rep1, address(0))));
    }

    // =============================================================== disputes

    function test_judges_neverConnectedToTheDeal() public {
        // The deal's sarraf and the customer's own sarraf opted in too.
        vm.prank(sA);
        escrow.setJudging(true);
        vm.prank(sB);
        escrow.setJudging(true);
        _optIn(4);
        for (uint256 k; k < 10; ++k) {
            vm.prevrandao(bytes32(k * 7919));
            uint256 id = _disputed(10e6);
            TomanEscrow.Part memory p = escrow.partOf(id, 0);
            assertTrue(p.judge1 != address(0) && p.judge2 != address(0) && p.judge1 != p.judge2);
            for (uint256 x; x < 2; ++x) {
                address jj = x == 0 ? p.judge1 : p.judge2;
                assertTrue(jj != sA && jj != sB && jj != rep1 && jj != cust, "never connected");
            }
        }
    }

    function test_judgeDecides_afterEvidence_withinThreeDays() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.prank(p.judge1);
        vm.expectRevert("Toman: not the judge");
        escrow.decide(id, 0, 40e6, 0); // evidence time first
        vm.prank(rep1);
        escrow.addEvidence(id, 0, keccak256("rep statement"));
        vm.warp(block.timestamp + 24 hours);
        vm.prank(cust);
        vm.expectRevert("Toman: too late");
        escrow.addEvidence(id, 0, keccak256("late"));
        vm.prank(p.judge2);
        vm.expectRevert("Toman: not the judge");
        escrow.decide(id, 0, 40e6, 0);
        vm.prank(p.judge1);
        vm.expectRevert("Toman: more than the part");
        escrow.decide(id, 0, 101e6, 0);
        uint256 sABal = _bal(sA, tidB);
        vm.prank(p.judge1);
        escrow.decide(id, 0, 40e6, keccak256("reason"));
        assertEq(_bal(sA, tidB), sABal + 40e6);
        assertEq(_bal(cust, tidB), 5_000e6 - 40e6);
        _is(id, 0, TomanEscrow.State.Closed);
    }

    function test_firstJudgeSilent_secondDecides() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.warp(block.timestamp + 24 hours + 3 days);
        assertEq(escrow.judgeNow(id, 0), p.judge2);
        vm.prank(p.judge1);
        vm.expectRevert("Toman: not the judge");
        escrow.decide(id, 0, 0, 0);
        vm.prank(p.judge2);
        escrow.decide(id, 0, 0, 0);
        assertEq(_bal(cust, tidB), 5_000e6);
    }

    function test_twoJudgesFail_undecided_onlyBothSignaturesSplit() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.warp(block.timestamp + 24 hours + 6 days - 1);
        vm.expectRevert("Toman: not due");
        escrow.settle(id, 0);
        vm.warp(block.timestamp + 1);
        vm.prank(p.judge2);
        vm.expectRevert("Toman: not the judge");
        escrow.decide(id, 0, 0, 0);
        escrow.settle(id, 0);
        _is(id, 0, TomanEscrow.State.Undecided);
        // Time never moves it again.
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert("Toman: not due");
        escrow.settle(id, 0);
        // One signature, or two different splits, are not enough.
        bytes memory c = _sig(custPk, id, 0, 70e6);
        vm.expectRevert("Toman: not signed by both");
        escrow.splitBySignatures(id, 0, 70e6, "", c);
        vm.expectRevert("Toman: not signed by both");
        escrow.splitBySignatures(id, 0, 70e6, _sig(rep1Pk, id, 0, 60e6), c);
        vm.expectRevert("Toman: not signed by both");
        escrow.splitBySignatures(id, 0, 70e6, _sig(custPk, id, 0, 70e6), c);
        uint256 sABal = _bal(sA, tidB);
        vm.prank(outsider);
        escrow.splitBySignatures(id, 0, 70e6, _sig(rep1Pk, id, 0, 70e6), c);
        assertEq(_bal(sA, tidB), sABal + 70e6);
        assertEq(_bal(cust, tidB), 4_900e6 + 30e6);
    }

    function test_split_oneSideCallsItself() public {
        uint256 id = _disputed(100e6); // nobody to judge: Undecided at once
        _is(id, 0, TomanEscrow.State.Undecided);
        vm.prank(rep1);
        escrow.splitBySignatures(id, 0, 50e6, "", _sig(custPk, id, 0, 50e6));
        assertEq(_bal(cust, tidB), 4_950e6);
    }

    function test_split_contractAccount_erc1271() public {
        OneDigestWallet w = new OneDigestWallet();
        _addMember(sA, address(w));
        gate.set(address(w), true);
        uint256 id = _sale(_legs1(100e6, address(w), sA), 0);
        vm.prank(address(w));
        escrow.markSent(id, 0, 0, 0);
        vm.prank(cust);
        escrow.dispute(id, 0, 2, 0);
        bytes memory c = _sig(custPk, id, 0, 10e6);
        vm.expectRevert("Toman: not signed by both");
        escrow.splitBySignatures(id, 0, 10e6, hex"01", c);
        w.set(_digest(id, 0, 10e6));
        assertEq(escrow.splitDigest(id, 0, 10e6), _digest(id, 0, 10e6));
        escrow.splitBySignatures(id, 0, 10e6, hex"01", c);
        assertEq(_bal(cust, tidB), 4_990e6);
    }

    function test_fewEligible_oneJudgeThenUndecided() public {
        _optIn(1);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.judge1, j[0]);
        assertEq(p.judge2, address(0));
        assertEq(escrow.dueAt(id, 0), block.timestamp + 24 hours + 3 days);
        vm.warp(block.timestamp + 24 hours + 3 days);
        escrow.settle(id, 0);
        _is(id, 0, TomanEscrow.State.Undecided);
    }

    function test_noEligible_straightToUndecided() public {
        vm.prank(sA);
        escrow.setJudging(true); // the deal's sarraf: never
        uint256 id = _disputed(100e6);
        _is(id, 0, TomanEscrow.State.Undecided);
    }

    function test_refusal_eachSideOnce_replaced() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.prank(outsider);
        vm.expectRevert("Toman: not a party");
        escrow.refuseJudge(id, 0, p.judge1);
        vm.prank(rep1);
        escrow.refuseJudge(id, 0, p.judge1);
        TomanEscrow.Part memory q = escrow.partOf(id, 0);
        assertEq(q.judge1, p.judge2, "the other judge goes first");
        assertEq(q.judge2, address(0), "a new second judge is drawn later");
        assertEq(q.drawBlock, block.number + 1);
        vm.expectRevert("Toman: nothing to draw");
        escrow.drawJudges(id, 0); // not from a block that exists yet
        _drawJudges(id, 0);
        q = escrow.partOf(id, 0);
        assertTrue(q.judge2 != address(0) && q.judge2 != p.judge1 && q.judge2 != p.judge2, "replaced");
        vm.prank(rep1);
        vm.expectRevert("Toman: already refused");
        escrow.refuseJudge(id, 0, q.judge2);
        vm.prank(cust);
        escrow.refuseJudge(id, 0, q.judge2);
        _drawJudges(id, 0);
        TomanEscrow.Part memory r = escrow.partOf(id, 0);
        // Four in the pool, two refused: the two left judge.
        assertEq(r.judge1, p.judge2);
        assertTrue(r.judge2 != address(0) && r.judge2 != q.judge2 && r.judge2 != p.judge1);
    }

    function test_refusal_noReplacement_shrinksToUndecided() public {
        _optIn(2);
        uint256 id = _disputed(100e6);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        vm.prank(rep1);
        escrow.refuseJudge(id, 0, p.judge1);
        _drawJudges(id, 0);
        TomanEscrow.Part memory q = escrow.partOf(id, 0);
        assertEq(q.judge1, p.judge2, "the second moves up");
        assertEq(q.judge2, address(0), "nobody left to draw");
        vm.prank(cust);
        escrow.refuseJudge(id, 0, q.judge1);
        _is(id, 0, TomanEscrow.State.Disputed);
        _drawJudges(id, 0);
        _is(id, 0, TomanEscrow.State.Undecided);
    }

    /// The draw uses a block made after the dispute opened: the opener cannot
    /// know it, and the one who draws cannot choose it.
    function test_draw_fromACommittedBlock_sameForAnyCaller() public {
        _optIn(4);
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.judge1, address(0), "nobody drawn when it opens");
        assertEq(p.drawBlock, block.number + 1);
        vm.roll(block.number + 2);
        uint256 snap = vm.snapshotState();
        vm.prevrandao(bytes32(uint256(1)));
        vm.prank(rep1);
        escrow.drawJudges(id, 0);
        address a = escrow.partOf(id, 0).judge1;
        vm.revertToState(snap);
        vm.prevrandao(bytes32(uint256(2)));
        vm.warp(block.timestamp + 1 hours);
        vm.prank(cust);
        escrow.drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, a, "the caller and time do not change it");
        vm.expectRevert("Toman: nothing to draw");
        escrow.drawJudges(id, 0);
    }

    function test_draw_hashGone_recommits() public {
        _optIn(4);
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        vm.roll(block.number + 300);
        escrow.drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.judge1, address(0));
        assertEq(p.drawBlock, block.number + 1, "a new block committed");
        _drawJudges(id, 0);
        assertTrue(escrow.partOf(id, 0).judge1 != address(0));
    }

    /// The customer's sarraf when the deal opened is never a judge, even after
    /// the customer left it.
    function test_customersSarrafAtOpen_neverJudges() public {
        vm.prank(sB);
        escrow.setJudging(true);
        _optIn(1);
        uint256 id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.prank(sB);
        registry.removeMember(cust);
        assertEq(registry.sarrafOf(cust), address(0));
        vm.prank(cust);
        escrow.dispute(id, 0, 1, 0);
        _drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.judge1, j[0]);
        assertEq(p.judge2, address(0), "sB stays out");
        assertEq(escrow.dealOf(id).custSarraf, sB);
    }

    function test_evidence_whenUndecidedAtOnce() public {
        uint256 id = _disputed(100e6); // nobody to judge
        _is(id, 0, TomanEscrow.State.Undecided);
        vm.prank(cust);
        escrow.addEvidence(id, 0, keccak256("statement line"));
        vm.warp(block.timestamp + 24 hours);
        vm.prank(cust);
        vm.expectRevert("Toman: too late");
        escrow.addEvidence(id, 0, keccak256("later"));
    }

    function test_partiesMustBeTheSarrafsOwn() public {
        vm.prank(cust);
        vm.expectRevert("Toman: bad payer");
        iou.safeTransferFrom(cust, address(escrow), tidB, 1e6, abi.encode(SALE, sA, uint256(0), _legs1(1e6, outsider, sA)));
        vm.prank(sA);
        vm.expectRevert("Toman: bad confirmer");
        iou.safeTransferFrom(sA, address(escrow), tidA, 1e6, abi.encode(PURCHASE, custA, uint256(0), _legs1(1e6, address(0xdead), address(0))));
        vm.prank(sA);
        vm.expectRevert("Toman: bad representative");
        iou.safeTransferFrom(sA, address(escrow), tidA, 1e6, abi.encode(FLOAT, outsider, uint256(0), new TomanEscrow.Leg[](0)));
        uint256 id = _sale(_legs1(1e6, address(0), sA), 1 days);
        vm.prank(sA);
        vm.expectRevert("Toman: bad payer");
        escrow.assignPayer(id, 0, outsider);
    }

    function test_refusal_onlyInTheEvidenceWindow() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        address j1 = escrow.partOf(id, 0).judge1;
        vm.warp(block.timestamp + 24 hours);
        vm.prank(cust);
        vm.expectRevert("Toman: too late");
        escrow.refuseJudge(id, 0, j1);
    }

    function test_giveWay_duringDispute_confirmerConfirms() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        vm.prank(cust);
        escrow.confirm(id, 0);
        assertEq(_bal(sA, tidB), 100e6);
    }

    function test_giveWay_whenUndecided_payerReturns() public {
        uint256 id = _disputed(100e6);
        _is(id, 0, TomanEscrow.State.Undecided);
        vm.prank(rep1);
        escrow.returnToOwner(id, 0);
        assertEq(_bal(cust, tidB), 5_000e6);
    }

    function test_disputedPart_doesNotHoldTheOthers() public {
        _optIn(4);
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        l[0] = TomanEscrow.Leg(60e6, rep1, sA);
        l[1] = TomanEscrow.Leg(40e6, rep2, sA);
        uint256 id = _sale(l, 1 days);
        _sent(id, 0, rep1);
        _sent(id, 1, rep2);
        vm.prank(cust);
        escrow.confirm(id, 0);
        assertEq(_bal(sA, tidB), 0);
        vm.prank(cust);
        escrow.dispute(id, 1, 1, 0);
        assertEq(_bal(sA, tidB), 0, "a dispute opening pays nothing (kept cheap)");
        vm.prank(outsider);
        escrow.payOut(id);
        assertEq(_bal(sA, tidB), 60e6, "confirmed part paid once the other is disputed");
        vm.expectRevert("Toman: nothing to pay");
        escrow.payOut(id);
    }

    function test_judgeSuspendedOrDecertified_cannotDecide() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        address j1 = escrow.partOf(id, 0).judge1;
        vm.warp(block.timestamp + 24 hours);
        vm.mockCall(address(sarrafRegistry), abi.encodeCall(ITomanSarrafs.isSuspended, (j1)), abi.encode(true));
        vm.prank(j1);
        vm.expectRevert("Toman: judge not eligible");
        escrow.decide(id, 0, 0, 0);
        escrow.pruneJudge(j1);
        assertFalse(escrow.isJudging(j1));
    }

    /// The customer cannot take the case from a drawn judge by joining it.
    function test_judgeWhoBecameTheCustomersSarraf_stillDecides() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        address j1 = escrow.partOf(id, 0).judge1;
        vm.warp(block.timestamp + 24 hours);
        vm.mockCall(address(registry), abi.encodeCall(ITomanMembers.boundTo, (cust, j1)), abi.encode(true));
        vm.prank(j1);
        escrow.decide(id, 0, 0, 0);
        _is(id, 0, TomanEscrow.State.Closed);
    }

    function test_setJudging_rules() public {
        vm.prank(rep1);
        vm.expectRevert("Toman: not certified");
        escrow.setJudging(true);
        vm.startPrank(j[0]);
        escrow.setJudging(true);
        vm.expectRevert("Toman: already judging");
        escrow.setJudging(true);
        escrow.setJudging(false);
        vm.expectRevert("Toman: not judging");
        escrow.setJudging(false);
        vm.stopPrank();
        vm.expectRevert("Toman: still eligible");
        escrow.pruneJudge(j[1]);
    }

    function test_disputeOnlyWhenSent_byAParty() public {
        uint256 id = _shopSale(100e6);
        vm.prank(cust);
        vm.expectRevert("Toman: wrong state");
        escrow.dispute(id, 0, 1, 0);
        _sent(id, 0, rep1);
        vm.prank(outsider);
        vm.expectRevert("Toman: not a party");
        escrow.dispute(id, 0, 1, 0);
        vm.prank(rep1);
        vm.expectRevert("Toman: reason");
        escrow.dispute(id, 0, 5, 0);
        vm.prank(rep1);
        escrow.dispute(id, 0, 2, 0);
    }

    // ================================================================= pause

    function test_pause_delaysPayout_intoOwed_stepsStillWork() public {
        uint256 id = _shopSale(100e6);
        vm.prank(maintainer);
        guard.pause();
        _sent(id, 0, rep1); // no money moves
        vm.prank(cust);
        escrow.confirm(id, 0);
        _is(id, 0, TomanEscrow.State.Closed);
        assertEq(escrow.owed(sA, tidB), 100e6, "booked, not lost");
        vm.prank(sA);
        vm.expectRevert("Guard: paused");
        escrow.claim(tidB, 100e6);
        vm.prank(maintainer);
        guard.unpause();
        vm.prank(sA);
        escrow.claim(tidB, 100e6);
        assertEq(_bal(sA, tidB), 100e6);
        assertEq(_bal(address(escrow), tidB), 0);
    }

    function test_pause_refundAtDeadline_owedToOwner() public {
        uint256 id = _shopSale(100e6);
        vm.prank(maintainer);
        guard.pause();
        vm.warp(block.timestamp + 15 minutes);
        escrow.settle(id, 0);
        assertEq(escrow.owed(cust, tidB), 100e6);
        assertEq(escrow.owed(sA, tidB), 0, "never to the other side");
    }

    /// A cap bounds what comes into a wallet from others; it must not keep
    /// hawala that already belongs to the payee in the escrow.
    function test_walletCap_doesNotHoldBackAPayout() public {
        uint256 id = _purchase(1_500e6, rep1, 1 days);
        _sent(id, 0, custA);
        vm.prank(maintainer);
        guard.setWalletCap(custA, 1);
        vm.prank(rep1);
        escrow.confirm(id, 0);
        assertEq(_bal(custA, tidA), 1_500e6);
        assertEq(escrow.owed(custA, tidA), 0);
    }

    function test_holdingGate_payeeWithoutWords_owed() public {
        gate.set(custA, false);
        uint256 id = _purchase(1_500e6, rep1, 0);
        _sent(id, 0, custA);
        vm.prank(rep1);
        escrow.confirm(id, 0);
        assertEq(escrow.owed(custA, tidA), 1_500e6);
        vm.prank(custA);
        vm.expectRevert("IouToken: recovery words needed");
        escrow.claim(tidA, 1_500e6);
        vm.prank(custA);
        escrow.claim(tidA, 900e6);
        assertEq(escrow.owed(custA, tidA), 600e6);
    }

    function test_maintainerHasNoPower() public {
        _optIn(4);
        uint256 id = _disputed(100e6);
        vm.warp(block.timestamp + 24 hours);
        vm.startPrank(maintainer);
        vm.expectRevert("Toman: not the judge");
        escrow.decide(id, 0, 0, 0);
        vm.expectRevert("Toman: not the payer");
        escrow.returnToOwner(id, 0);
        vm.expectRevert("Toman: not the confirmer");
        escrow.confirm(id, 0);
        vm.stopPrank();
    }

    // ===================================================================== gas

    /// Under the paymaster's 300k for sponsored steps with a full judge pool
    /// (measured as whole transactions with --isolate: 21k base included),
    /// and funding / paying out a 12-part deal under the 800k ordinary cap.
    function test_gas_fullPool_andLargestDeal() public {
        address[] memory more = new address[](20);
        for (uint256 i; i < 20; ++i) more[i] = makeAddr(string.concat("pool", vm.toString(i)));
        _certifyAll(more);
        _optIn(4);
        for (uint256 i; i < 20; ++i) {
            vm.prank(more[i]);
            escrow.setJudging(true);
        }
        assertEq(escrow.judgePoolSize(), 24);
        vm.prank(sA);
        vm.expectRevert("Toman: judge pool full");
        escrow.setJudging(true);

        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](12);
        for (uint256 i; i < 12; ++i) l[i] = TomanEscrow.Leg(10e6, rep1, i % 2 == 0 ? sA : rep1);
        uint256 g0 = gasleft();
        uint256 id = _sale(l, 1 days);
        assertLt(g0 - gasleft(), 700_000, "fund 12 parts, under the 800k ordinary cap");
        for (uint256 i; i < 12; ++i) _sent(id, i, rep1);
        for (uint256 i; i < 11; ++i) {
            vm.prank(cust);
            escrow.confirm(id, i);
        }
        vm.prank(cust);
        uint256 g = gasleft();
        escrow.dispute(id, 11, 1, 0);
        assertLt(g - gasleft(), 120_000, "dispute");
        vm.roll(block.number + 2);
        g = gasleft();
        escrow.drawJudges(id, 11);
        assertLt(g - gasleft(), 250_000, "draw, full pool");
        g = gasleft();
        escrow.payOut(id);
        assertLt(g - gasleft(), 600_000, "pay out 11 parts");
        assertEq(_bal(sA, tidB) + _bal(rep1, tidB), 110e6);
    }

    // ==================================================== the hand-out rule

    function test_pool_handOutEscrow_setOnceByTheDeployer() public {
        assertEq(pool.handOutEscrow(), address(escrow));
        vm.expectRevert("ReservePool: escrow already set");
        pool.initHandOutEscrow(address(1));
        vm.prank(outsider);
        vm.expectRevert("ReservePool: only deployer");
        pool.initHandOutEscrow(address(1));
        // Still: own hawala to anyone else is refused.
        vm.expectRevert("ReservePool: not your member");
        pool.checkHandOut(sA, cust);
        vm.expectRevert("ReservePool: not your member");
        pool.checkHandOut(sA, address(0));
        pool.checkHandOut(sA, address(escrow));
    }

    // ================================================================== fuzz

    /// Any parts, any outcome per part: everything funded is paid out exactly
    /// once, to payee or owner, and nothing is left behind.
    function testFuzz_splitPayouts_noDust(uint256 seed, uint8 nParts) public {
        uint256 n = bound(nParts, 1, 12);
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](n);
        uint256 total;
        for (uint256 i; i < n; ++i) {
            uint256 a = bound(uint256(keccak256(abi.encode(seed, i))), 1, 300e6);
            l[i] = TomanEscrow.Leg(a, rep1, sA);
            total += a;
        }
        uint256 id = _sale(l, 1 days);
        uint256 toSarraf;
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, "o", i)));
            uint256 a = l[i].amount;
            uint256 mode = r % 4;
            if (mode == 0) {
                vm.prank(cust);
                escrow.confirm(id, i);
                toSarraf += a;
            } else if (mode == 1) {
                vm.prank(rep1);
                escrow.returnToOwner(id, i);
            } else {
                vm.prank(rep1);
                escrow.markSent(id, i, 0, 0);
                vm.prank(cust);
                escrow.dispute(id, i, 1, 0);
                uint256 part = (r >> 8) % (a + 1);
                vm.prank(rep1);
                escrow.splitBySignatures(id, i, part, "", _sig(custPk, id, i, part));
                toSarraf += part;
            }
        }
        assertEq(_bal(sA, tidB), toSarraf, "payee");
        assertEq(_bal(cust, tidB), 5_000e6 - toSarraf, "owner");
        assertEq(_bal(address(escrow), tidB), 0, "no dust");
        assertLe(toSarraf, total);
    }
}
