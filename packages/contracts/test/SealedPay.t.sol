// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {WordsGate} from "./ShopEscrow.t.sol";
import {SealedPay, ISealedIou, ISealedMembers, ISealedSarrafs} from "../src/SealedPay.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";

/// A recipient contract that does whatever a test asks when it is paid.
contract Recipient {
    enum Mode {
        Accept,
        Refuse,
        BurnGas,
        ReopenSame,
        RefundSame,
        WrongAnswer
    }

    SealedPay internal pay;
    Mode public mode;
    bytes internal again;
    uint256 public hits;
    bool public reentered;

    constructor(SealedPay pay_) {
        pay = pay_;
    }

    function set(Mode m, bytes calldata call_) external {
        (mode, again) = (m, call_);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        if (mode == Mode.Refuse) revert("no thanks");
        if (mode == Mode.WrongAnswer) return 0xdeadbeef;
        if (mode == Mode.BurnGas) while (true) ++hits;
        if (mode == Mode.ReopenSame || mode == Mode.RefundSame) {
            (bool ok,) = address(pay).call(again);
            reentered = ok;
        }
        ++hits;
        return this.onERC1155Received.selector;
    }
}

abstract contract SealedBase is ArmBase {
    SealedPay internal pay;
    WordsGate internal gate;
    ProtocolGuard internal guard;
    address internal maintainer = makeAddr("maintainer");
    address internal opener = makeAddr("opener");
    address internal payer; // memberA1
    address internal payee; // recipient1, another sarraf's member
    uint256 internal tid;

    bytes32 internal constant SALT = keccak256("salt");

    function setUp() public virtual override {
        super.setUp();
        gate = new WordsGate();
        guard = new ProtocolGuard(maintainer, sarrafRegistry, type(uint256).max, type(uint256).max);
        pay = new SealedPay(
            ISealedIou(address(iou)),
            ISealedMembers(address(registry)),
            ISealedSarrafs(address(sarrafRegistry)),
            maintainer,
            opener
        );
        address[] memory exempt = new address[](1);
        exempt[0] = address(pay);
        iou.initHoldingGate(address(gate), exempt);
        iou.initGuard(address(guard));
        gate.set(sarrafA, true);
        payer = memberA1;
        gate.set(payer, true);
        payee = recipient1;
        _certify(sarrafA);
        _addMember(sarrafA, payer);
        vm.prank(sarrafA);
        pool.issue(payer, 5_000e6);
        tid = _id(sarrafA);
    }

    function _send(address from, uint256 amount, bytes32 seal) internal {
        vm.prank(from);
        iou.safeTransferFrom(from, address(pay), tid, amount, abi.encode(seal));
    }

    function _pay(uint256 amount, address to, bytes32 salt) internal returns (bytes32 seal) {
        seal = pay.sealOf(payer, tid, amount, to, salt);
        _send(payer, amount, seal);
    }

    function _state(uint256 amount, bytes32 seal) internal view returns (uint256) {
        return pay.stateOf(pay.keyOf(payer, tid, amount, seal));
    }

    function _bal(address who) internal view returns (uint256) {
        return iou.balanceOf(who, tid);
    }
}

contract SealedPayTest is SealedBase {
    // ------------------------------------------------------------- the path

    function test_payAndOpen() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        assertEq(_bal(address(pay)), 100e6);
        assertEq(_state(100e6, seal), block.timestamp + 10 minutes);
        vm.expectEmit();
        emit SealedPay.Delivered(payer, seal, payee);
        vm.prank(outsider); // knowing the contents is enough
        pay.open(payer, tid, 100e6, payee, SALT);
        assertEq(_bal(payee), 100e6);
        assertEq(_bal(address(pay)), 0);
        assertEq(_state(100e6, seal), 1);
    }

    /// Nothing the payer's transaction writes contains the recipient.
    function test_payingRevealsNothing() public {
        vm.recordLogs();
        _pay(100e6, payee, SALT);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 word = bytes32(uint256(uint160(payee)));
        for (uint256 i; i < logs.length; ++i) {
            for (uint256 k; k < logs[i].topics.length; ++k) assertTrue(logs[i].topics[k] != word);
            for (uint256 k; k + 32 <= logs[i].data.length; k += 32) {
                bytes memory d = logs[i].data;
                bytes32 w;
                assembly {
                    w := mload(add(add(d, 32), k))
                }
                assertTrue(w != word);
            }
        }
    }

    function test_refund_byAnyoneOnceDue_neverBefore() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        uint256 due = _state(100e6, seal);
        vm.warp(due - 1);
        vm.prank(payer);
        vm.expectRevert("Sealed: too early");
        pay.refund(payer, tid, 100e6, seal);
        vm.warp(due);
        vm.expectRevert("Sealed: too late");
        pay.open(payer, tid, 100e6, payee, SALT);
        vm.prank(outsider);
        pay.refund(payer, tid, 100e6, seal);
        assertEq(_bal(payer), 5_000e6);
        assertEq(_state(100e6, seal), 2);
        vm.expectRevert("Sealed: nothing to return");
        pay.refund(payer, tid, 100e6, seal);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 100e6, payee, SALT);
    }

    function test_openerReturnsEarly_onlyToThePayer() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        vm.prank(maintainer);
        vm.expectRevert("Sealed: too early");
        pay.refund(payer, tid, 100e6, seal);
        vm.prank(opener);
        pay.refund(payer, tid, 100e6, seal);
        assertEq(_bal(payer), 5_000e6);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 100e6, payee, SALT);
    }

    function test_openedCannotBeRefunded() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        pay.open(payer, tid, 100e6, payee, SALT);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert("Sealed: nothing to return");
        pay.refund(payer, tid, 100e6, seal);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 100e6, payee, SALT);
    }

    // ------------------------------------------------------- no third address

    /// forge-config: default.fuzz.runs = 512
    function testFuzz_onlyTheSealedContentsOpen(
        address wrongTo,
        address wrongPayer,
        uint256 wrongId,
        uint256 wrongAmount,
        bytes32 wrongSalt
    ) public {
        _pay(100e6, payee, SALT);
        if (wrongTo != payee) {
            vm.expectRevert("Sealed: nothing to open");
            pay.open(payer, tid, 100e6, wrongTo, SALT);
        }
        if (wrongPayer != payer) {
            vm.expectRevert("Sealed: nothing to open");
            pay.open(wrongPayer, tid, 100e6, payee, SALT);
        }
        if (wrongId != tid) {
            vm.expectRevert("Sealed: nothing to open");
            pay.open(payer, wrongId, 100e6, payee, SALT);
        }
        if (wrongAmount != 100e6) {
            vm.expectRevert("Sealed: nothing to open");
            pay.open(payer, tid, wrongAmount, payee, SALT);
        }
        if (wrongSalt != SALT) {
            vm.expectRevert("Sealed: nothing to open");
            pay.open(payer, tid, 100e6, payee, wrongSalt);
        }
    }

    /// The seal names an amount: paying another one makes it unopenable.
    function test_payingAnotherAmount_onlyRefunds() public {
        bytes32 seal = pay.sealOf(payer, tid, 100e6, payee, SALT);
        _send(payer, 99e6, seal);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 100e6, payee, SALT);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 99e6, payee, SALT);
        vm.warp(block.timestamp + 10 minutes);
        pay.refund(payer, tid, 99e6, seal);
        assertEq(_bal(payer), 5_000e6);
    }

    /// Somebody else paying to a copied seal neither uses it up nor is opened.
    function test_copiedSeal_doesNotBlockThePayer() public {
        bytes32 seal = pay.sealOf(payer, tid, 100e6, payee, SALT);
        vm.prank(payer);
        iou.safeTransferFrom(payer, outsider, tid, 100e6, "");
        _send(outsider, 100e6, seal);
        _send(payer, 100e6, seal);
        pay.open(payer, tid, 100e6, payee, SALT);
        assertEq(_bal(payee), 100e6);
        vm.expectRevert("Sealed: nothing to open");
        pay.open(outsider, tid, 100e6, payee, SALT);
        vm.warp(block.timestamp + 10 minutes);
        pay.refund(outsider, tid, 100e6, seal);
        assertEq(_bal(outsider), 100e6);
    }

    // ------------------------------------------------------------------ replay

    function test_aSealIsUsedOnce() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        vm.expectRevert("Sealed: already used");
        _send(payer, 100e6, seal);
        pay.open(payer, tid, 100e6, payee, SALT);
        vm.expectRevert("Sealed: already used");
        _send(payer, 100e6, seal);

        bytes32 other = _pay(100e6, payee, keccak256("2"));
        vm.warp(block.timestamp + 10 minutes);
        pay.refund(payer, tid, 100e6, other);
        vm.expectRevert("Sealed: already used");
        _send(payer, 100e6, other);
    }

    function test_anotherChainOrContract_hasOtherSeals() public {
        bytes32 here = pay.sealOf(payer, tid, 100e6, payee, SALT);
        SealedPay twin = new SealedPay(
            ISealedIou(address(iou)), ISealedMembers(address(registry)), ISealedSarrafs(address(sarrafRegistry)), maintainer, opener
        );
        assertTrue(twin.sealOf(payer, tid, 100e6, payee, SALT) != here, "contract");
        _send(payer, 100e6, here);
        vm.chainId(block.chainid + 1);
        assertTrue(pay.sealOf(payer, tid, 100e6, payee, SALT) != here, "chain");
        vm.expectRevert("Sealed: nothing to open");
        pay.open(payer, tid, 100e6, payee, SALT);
    }

    // -------------------------------------------------------- ways in refused

    function test_otherWaysIn() public {
        vm.startPrank(payer);
        vm.expectRevert("Sealed: not a payment");
        iou.safeTransferFrom(payer, address(pay), tid, 1e6, "");
        vm.expectRevert("Sealed: not a payment");
        iou.safeTransferFrom(payer, address(pay), tid, 0, abi.encode(SALT));
        uint256[] memory one = new uint256[](1);
        one[0] = tid;
        uint256[] memory amt = new uint256[](1);
        amt[0] = 1e6;
        vm.expectRevert();
        iou.safeBatchTransferFrom(payer, address(pay), one, amt, abi.encode(SALT));
        iou.setApprovalForAll(outsider, true);
        vm.stopPrank();
        vm.prank(outsider);
        vm.expectRevert("Sealed: not a payment");
        iou.safeTransferFrom(payer, address(pay), tid, 1e6, abi.encode(SALT));
        vm.prank(payer);
        vm.expectRevert("Sealed: not the hawala token");
        pay.onERC1155Received(payer, payer, tid, 1e6, abi.encode(SALT));
    }

    /// A sarraf hands its own hawala out to its members only, by address.
    function test_sarrafsOwnHawala_cannotBeSealed() public {
        bytes32 seal = pay.sealOf(sarrafA, tid, 1e6, payee, SALT);
        vm.expectRevert("ReservePool: not your member");
        _send(sarrafA, 1e6, seal);
    }

    // --------------------------------------------------- recipients that refuse

    function _contractPayee(Recipient.Mode m) internal returns (Recipient r) {
        r = new Recipient(pay);
        r.set(m, "");
    }

    function test_refusingContract_payerGetsItBack() public {
        Recipient.Mode[2] memory modes = [Recipient.Mode.Refuse, Recipient.Mode.WrongAnswer];
        for (uint256 i; i < 2; ++i) {
            Recipient r = _contractPayee(modes[i]);
            bytes32 seal = _pay(100e6, address(r), SALT);
            vm.expectEmit();
            emit SealedPay.Returned(payer, seal);
            pay.open(payer, tid, 100e6, address(r), SALT);
            assertEq(_bal(payer), 5_000e6);
            assertEq(_bal(address(r)), 0);
            assertEq(_state(100e6, seal), 2);
        }
    }

    /// It gets its share of the gas and no more; if the rest cannot return the
    /// money, nothing has happened and the payment goes on waiting.
    function test_gasBurningContract_payerGetsItBack() public {
        Recipient r = _contractPayee(Recipient.Mode.BurnGas);
        bytes32 seal = _pay(100e6, address(r), SALT);
        vm.expectRevert();
        pay.open{gas: 200_000}(payer, tid, 100e6, address(r), SALT);
        assertGt(_state(100e6, seal), block.timestamp, "waiting");
        assertEq(_bal(address(pay)), 100e6);
        pay.open{gas: 300_000}(payer, tid, 100e6, address(r), SALT);
        assertEq(_bal(payer), 5_000e6);
        assertEq(_state(100e6, seal), 2);
    }

    /// Too little gas reverts; it never turns a good payment into a refund.
    /// forge-config: default.fuzz.runs = 512
    function testFuzz_lowGasCannotForceARefund(uint256 gas_, bool paused) public {
        bytes32 seal = _pay(100e6, payee, SALT);
        gas_ = bound(gas_, 5_000, 400_000);
        if (paused) {
            vm.prank(maintainer);
            guard.pause();
        }
        (bool ok,) = address(pay).call{gas: gas_}(abi.encodeCall(pay.open, (payer, tid, 100e6, payee, SALT)));
        if (ok) assertEq(_bal(payee), 100e6);
        else assertGt(_state(100e6, seal), block.timestamp, "still open");
        assertEq(_bal(payer), 4_900e6);
    }

    /// The same for an account that refuses, or uses up all it is given: the
    /// payment returns whole, or waits.
    /// forge-config: default.fuzz.runs = 512
    function testFuzz_anyGas_refusedPaymentReturnsOrWaits(uint256 gas_, bool burns) public {
        Recipient r = _contractPayee(burns ? Recipient.Mode.BurnGas : Recipient.Mode.Refuse);
        bytes32 seal = _pay(100e6, address(r), SALT);
        gas_ = bound(gas_, 5_000, 400_000);
        (bool ok,) = address(pay).call{gas: gas_}(abi.encodeCall(pay.open, (payer, tid, 100e6, address(r), SALT)));
        assertEq(_bal(address(r)), 0);
        assertEq(_bal(payer), ok ? 5_000e6 : 4_900e6);
        if (ok) assertEq(_state(100e6, seal), 2);
        else assertGt(_state(100e6, seal), block.timestamp, "still open");
    }

    function test_reentry_changesNothing() public {
        Recipient r = new Recipient(pay);
        bytes32 seal = pay.sealOf(payer, tid, 100e6, address(r), SALT);
        _pay(50e6, payee, SALT); // money of somebody else's payment to go for
        r.set(Recipient.Mode.ReopenSame, abi.encodeCall(pay.open, (payer, tid, 100e6, address(r), SALT)));
        _send(payer, 100e6, seal);
        pay.open(payer, tid, 100e6, address(r), SALT);
        assertEq(r.hits(), 1);
        assertFalse(r.reentered());

        Recipient q = new Recipient(pay);
        bytes32 seal2 = pay.sealOf(payer, tid, 100e6, address(q), SALT);
        q.set(Recipient.Mode.RefundSame, abi.encodeCall(pay.refund, (payer, tid, 100e6, seal2)));
        vm.prank(maintainer);
        pay.setOpener(address(q)); // even as the one who may return early
        _send(payer, 100e6, seal2);
        pay.open(payer, tid, 100e6, address(q), SALT);
        assertFalse(q.reentered());
        assertEq(_bal(address(q)), 100e6);
        assertEq(_bal(address(pay)), 50e6);
    }

    function test_recipientWithoutWords_payerGetsItBack() public {
        _pay(1_000e6, payee, SALT); // payee has no recovery words
        pay.open(payer, tid, 1_000e6, payee, SALT);
        assertEq(_bal(payee), 0);
        assertEq(_bal(payer), 5_000e6);
    }

    /// Many people's money is here: a cap on wallets must not stop payments.
    function test_contractItselfIsNotCapped() public {
        vm.prank(maintainer);
        guard.setDefaultWalletCap(2_000e6);
        _pay(1_500e6, payee, SALT);
        _pay(1_500e6, payee, keccak256("2"));
        assertEq(_bal(address(pay)), 3_000e6);
    }

    /// Nor may it keep the money here: both ways out work at any cap.
    function test_walletCap_stopsNeitherOpenNorRefund() public {
        _pay(1_500e6, payee, SALT);
        bytes32 seal = _pay(3_000e6, payee, keccak256("2"));
        gate.set(payee, true);
        vm.prank(maintainer);
        guard.setDefaultWalletCap(0);
        pay.open(payer, tid, 1_500e6, payee, SALT);
        assertEq(_bal(payee), 1_500e6);
        vm.warp(block.timestamp + 10 minutes);
        pay.refund(payer, tid, 3_000e6, seal);
        assertEq(_bal(payer), 3_500e6);
    }

    /// The payer's own limit can block a return; the money waits, unspendable
    /// by anyone else, and arrives once there is room.
    function test_payerCannotTakeItBackYet_waits() public {
        bytes32 seal = _pay(4_500e6, payee, SALT);
        gate.set(payer, false);
        vm.warp(block.timestamp + 10 minutes);
        vm.expectRevert("IouToken: recovery words needed");
        pay.refund(payer, tid, 4_500e6, seal);
        assertEq(_bal(address(pay)), 4_500e6);
        gate.set(payer, true);
        pay.refund(payer, tid, 4_500e6, seal);
        assertEq(_bal(payer), 5_000e6);
    }

    function test_pause_waits_thenRefunds() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        vm.prank(maintainer);
        guard.pause();
        vm.expectRevert("Guard: paused");
        pay.open(payer, tid, 100e6, payee, SALT);
        vm.warp(block.timestamp + 72 hours);
        pay.refund(payer, tid, 100e6, seal);
        assertEq(_bal(payer), 5_000e6);
    }

    // ------------------------------------------------------------------- roles

    function test_opener_isTheMaintainersToSet() public {
        vm.expectRevert("Sealed: not maintainer");
        pay.setOpener(outsider);
        vm.prank(maintainer);
        pay.setOpener(outsider);
        assertEq(pay.opener(), outsider);
    }

    /// A certified sarraf: itself, also as another's customer. Anybody else: its
    /// sarraf now, else the one it had when it paid, else nobody's.
    function test_gasPayer() public {
        bytes32 seal = _pay(100e6, payee, SALT);
        bytes32 key = pay.keyOf(payer, tid, 100e6, seal);
        _gasPayer(key, payer, sarrafA, false);
        _gasPayer(key, sarrafA, sarrafA, false); // a certified sarraf: itself
        vm.prank(sarrafA);
        registry.removeMember(payer);
        _gasPayer(key, payer, sarrafA, true);

        // Paid as nobody's customer: whose hawala it is makes no difference.
        bytes32 later = _pay(100e6, payee, "later");
        _gasPayer(pay.keyOf(payer, tid, 100e6, later), payer, address(0), true);

        gate.set(sarrafB, true);
        _certify(sarrafB);
        _addMember(sarrafB, payer);
        _gasPayer(key, payer, sarrafB, false);

        vm.prank(sarrafB);
        registry.addMember(sarrafA);
        assertEq(registry.sarrafOf(sarrafA), sarrafB);
        _gasPayer(key, sarrafA, sarrafA, false);

        // Kept beside the state, and not changed by what becomes of the payment.
        vm.prank(sarrafB);
        registry.removeMember(payer);
        pay.refund(payer, tid, 100e6, seal);
        assertEq(pay.stateOf(key), 2);
        _gasPayer(key, payer, sarrafA, true);
    }

    function _gasPayer(bytes32 key, address who, address want, bool left) internal view {
        (address sarraf, bool former) = pay.gasPayerOf(key, who);
        assertEq(sarraf, want);
        assertEq(former, left);
    }

    /// forge-config: default.fuzz.runs = 512
    function testFuzz_payThenEitherEnd(uint256 amount, address to, bytes32 salt, bool opens, uint32 wait) public {
        vm.assume(to.code.length == 0 && uint160(to) > 0xffff && to != payer);
        amount = bound(amount, 1, 5_000e6);
        bytes32 seal = _pay(amount, to, salt);
        vm.warp(block.timestamp + wait);
        uint256 before = _bal(to);
        if (opens && wait < 10 minutes) {
            pay.open(payer, tid, amount, to, salt);
        } else if (wait >= 10 minutes) {
            pay.refund(payer, tid, amount, seal);
        } else {
            return;
        }
        assertEq(_bal(address(pay)), 0);
        assertEq(_bal(payer) + _bal(to) - before, 5_000e6);
    }
}

import {Vm} from "forge-std/Vm.sol";
