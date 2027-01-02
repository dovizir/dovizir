// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";

/// A smart account with one owner key, as the app's are (ERC-1271).
contract KeyAccount {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 digest, bytes calldata s) external view returns (bytes4) {
        address who = ecrecover(digest, uint8(s[64]), bytes32(s[0:32]), bytes32(s[32:64]));
        return who == owner && who != address(0) ? this.isValidSignature.selector : bytes4(0);
    }
}

contract KeyAccountFactory {
    uint256 public calls;

    function create(address owner) external returns (address) {
        ++calls;
        return address(new KeyAccount{salt: 0}(owner));
    }

    function addressOf(address owner) external view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(KeyAccount).creationCode, abi.encode(owner)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), code)))));
    }
}

/// A sarraf without a certification: it adds members who signed for it and
/// hands them its own hawala. Nothing else, and it cannot cost Dovizir more
/// than one sarraf's daily budget however many of them there are.
contract NewSarrafTest is PaymasterBase {
    address internal desk = makeAddr("newDesk");
    address internal alice;
    uint256 internal aliceKey;

    function setUp() public override {
        super.setUp();
        vm.deal(address(this), 1_000_000 ether);
        (alice, aliceKey) = makeAddrAndKey("alice");
        _open(desk);
    }

    /// Some USDT in the pool and the gas: all a new sarraf needs.
    function _open(address who) internal {
        _deposit(who, 1e6);
        pm.depositFor{value: registry.newSarrafGas()}(who);
    }

    function _sign(uint256 key, address account, address sarraf, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, registry.consentDigest(account, sarraf, deadline));
        return abi.encodePacked(r, s, v);
    }

    function _join(address sarraf, address account, uint256 key) internal {
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(key, account, sarraf, deadline);
        vm.prank(sarraf);
        registry.addMemberWithConsent(account, 1, deadline, sig);
    }

    // --------------------------------------------------- what it can do

    function test_newSarraf_addsAndHandsOut_withoutAnyCertification() public {
        _join(desk, alice, aliceKey);
        assertEq(registry.sarrafOf(alice), desk);
        _deposit(desk, 500e6);
        vm.prank(desk);
        pool.issue(alice, 400e6);
        assertEq(iou.balanceOf(alice, _id(desk)), 400e6);
        assertFalse(sarrafRegistry.isCertified(desk));
        // Sold hawala still counts as its backing.
        assertEq(sarrafRegistry.backingNow(desk), 501e6);
    }

    function test_handingOut_needsNoGas() public {
        _join(desk, alice, aliceKey);
        uint256 all = pm.withdrawable(desk);
        vm.prank(desk);
        pm.withdraw(payable(makeAddr("out")), all);
        vm.prank(desk);
        pool.issue(alice, 1e6);
    }

    function test_noLimitOnMembers() public {
        for (uint256 i = 1; i <= 150; ++i) {
            _join(desk, vm.addr(i), i);
        }
        assertEq(registry.memberCount(desk), 150);
    }

    function test_soldHawala_certifiesItsSeller() public {
        _join(desk, alice, aliceKey);
        _deposit(desk, 5_000e6);
        vm.prank(desk);
        pool.issue(alice, 5_000e6);
        vm.prank(sarrafRegistry.businessApprover());
        sarrafRegistry.approveBusiness(desk);
        vm.warp(block.timestamp + 7 days);
        vm.prank(desk);
        sarrafRegistry.evaluate();
        assertTrue(sarrafRegistry.isCertified(desk));
    }

    // --------------------------------------------------- what it cannot do

    function test_needsConsent() public {
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: consent needed");
        registry.addMember(alice);
    }

    function test_needsUsdtAndGas() public {
        uint256 deadline = block.timestamp + 1 days;
        address poor = makeAddr("poor");
        bytes memory sig = _sign(aliceKey, alice, poor, deadline);
        vm.startPrank(poor);
        vm.expectRevert("MemberRegistry: no USDT in the pool");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        vm.stopPrank();
        _deposit(poor, 1e6 - 1);
        vm.prank(poor);
        vm.expectRevert("MemberRegistry: no USDT in the pool");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        _deposit(poor, 1);
        vm.prank(poor);
        vm.expectRevert("MemberRegistry: not enough gas");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        uint256 need = registry.newSarrafGas();
        pm.depositFor{value: need - 1}(poor);
        vm.prank(poor);
        vm.expectRevert("MemberRegistry: not enough gas");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        pm.depositFor{value: 1}(poor);
        vm.prank(poor);
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    function test_cannotHandOutToAStranger_onAnyPath() public {
        vm.startPrank(desk);
        vm.expectRevert("ReservePool: not your member");
        pool.issue(alice, 1e6);
        vm.expectRevert("ReservePool: not your member");
        iou.safeTransferFrom(desk, alice, _id(desk), 1e6, "");
        vm.stopPrank();
    }

    function test_cannotReceiveMoves() public {
        _issueBacked(sarrafA, memberA1, 10e6);
        vm.prank(desk);
        sarrafRegistry.setAccepting(true);
        vm.prank(memberA1);
        vm.expectRevert("ReservePool: toSarraf not certified");
        pool.migrate(sarrafA, desk, 1e6);
    }

    function test_cannotStartARecovery() public {
        _join(desk, alice, aliceKey);
        vm.prank(alice);
        rec.setRecoverer(desk);
        vm.prank(desk);
        vm.expectRevert("Recovery: sarraf not certified");
        rec.initiate(alice, bytes32(uint256(1)), bytes32(uint256(2)));
    }

    // ------------------------------------------------- consent attacks

    function test_cannotCaptureAnAddress_withoutItsSignature() public {
        uint256 deadline = block.timestamp + 1 days;
        (, uint256 malloryKey) = makeAddrAndKey("mallory");
        bytes[5] memory bad = [
            bytes(""),
            new bytes(65),
            _sign(malloryKey, alice, desk, deadline), // someone else's key
            _sign(aliceKey, alice, sarrafB, deadline), // for another sarraf
            _sign(aliceKey, alice, desk, deadline + 1) // for another time
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(desk);
            vm.expectRevert("MemberRegistry: bad consent");
            registry.addMemberWithConsent(alice, 1, deadline, bad[i]);
        }
        // The address whose signature recovers to zero cannot be added either.
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(address(0), 1, deadline, new bytes(65));
    }

    function test_consent_notForAnotherChainOrDeployment() public {
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.chainId(block.chainid + 1);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        MemberRegistry other = new MemberRegistry(sarrafRegistry);
        assertTrue(other.consentDigest(alice, desk, deadline) != registry.consentDigest(alice, desk, deadline));
    }

    /// Someone watching the chain cannot use the signature for itself.
    function test_consent_copiedByAnotherSarraf() public {
        address thief = makeAddr("thief");
        _open(thief);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(thief);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    function test_consent_expires_andCannotBeOpenForLong() public {
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.warp(deadline + 1);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: consent expired");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        deadline = block.timestamp + 30 days + 1;
        sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: consent expired");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    function test_consent_cannotBeReplayed_afterLeavingOrRemoval() public {
        uint256 deadline = block.timestamp + 20 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(desk);
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        vm.prank(alice);
        registry.leave(address(0));
        vm.warp(block.timestamp + 4 days); // the 72 hours are over
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(alice, 1, deadline, sig);

        sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(desk);
        registry.addMemberWithConsent(alice, 1, deadline, sig);
        vm.prank(desk);
        registry.removeMember(alice);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    function test_consent_canBeTakenBack() public {
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(alice);
        registry.cancelConsents();
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    /// A consent does not take a member away from its sarraf.
    function test_consent_neverMovesAMemberOfAnotherSarraf() public {
        _addMember(sarrafA, alice);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, alice, desk, deadline);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: already sponsored");
        registry.addMemberWithConsent(alice, 1, deadline, sig);
    }

    // --------------------------------------------------- smart accounts

    function test_consent_ofASmartAccount() public {
        KeyAccount account = new KeyAccount(alice);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory forged = _sign(uint256(keccak256("x")), address(account), desk, deadline);
        vm.prank(desk);
        vm.expectRevert("MemberRegistry: bad consent");
        registry.addMemberWithConsent(address(account), 1, deadline, forged);
        _join(desk, address(account), aliceKey);
        assertEq(registry.sarrafOf(address(account)), desk);
    }

    function _undeployed(address by, bytes memory create, bytes memory sig) internal pure returns (bytes memory) {
        return abi.encodePacked(
            abi.encode(by, create, sig), bytes32(0x6492649264926492649264926492649264926492649264926492649264926492)
        );
    }

    /// A new passkey account is not on the chain yet when it signs.
    function test_consent_ofAnAccountNotDeployedYet() public {
        KeyAccountFactory f = new KeyAccountFactory();
        vm.mockCall(address(pm), abi.encodeWithSignature("accountFactory()"), abi.encode(address(f)));
        address account = f.addressOf(alice);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(aliceKey, account, desk, deadline);
        vm.prank(desk);
        registry.addMemberWithConsent(
            account, 1, deadline, _undeployed(address(f), abi.encodeCall(f.create, (alice)), sig)
        );
        assertEq(registry.sarrafOf(account), desk);
        assertEq(KeyAccount(account).owner(), alice);
    }

    /// The registry never calls an address a stranger names: the recovery
    /// module trusts calls from it.
    function test_consent_cannotMakeTheRegistryCallAnythingElse() public {
        uint256 deadline = block.timestamp + 1 days;
        address[2] memory targets = [address(rec), address(new KeyAccountFactory())];
        for (uint256 i; i < 2; ++i) {
            vm.prank(desk);
            vm.expectRevert("MemberRegistry: unknown factory");
            registry.addMemberWithConsent(
                alice, 1, deadline, _undeployed(targets[i], abi.encodeWithSignature("onLeave(address)", memberA1), "")
            );
        }
    }

    // ------------------------------------------------- members' freedom

    function test_membersSendRedeemMoveAndLeave() public {
        _join(desk, alice, aliceKey);
        _deposit(desk, 100e6);
        vm.prank(desk);
        pool.issue(alice, 100e6);
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        vm.startPrank(alice);
        iou.safeTransferFrom(alice, outsider, _id(desk), 10e6, "");
        pool.redeem(desk, 10e6);
        pool.migrate(desk, sarrafB, 30e6);
        assertFalse(registry.isMember(alice), "moving ends the membership");
        pool.redeem(desk, 50e6);
        vm.stopPrank();
        assertEq(iou.balanceOf(alice, _id(desk)), 0);
    }

    // ------------------------------------------------- the gas amount

    function test_gasAmount_onlyTheMaintainer_withinBounds() public {
        address m = makeAddr("registryMaintainer");
        vm.mockCall(address(sarrafRegistry), abi.encodeWithSignature("maintainer()"), abi.encode(m));
        vm.expectRevert("MemberRegistry: not maintainer");
        registry.setNewSarrafGas(50 ether);
        vm.startPrank(m);
        vm.expectRevert("MemberRegistry: gas out of range");
        registry.setNewSarrafGas(1 ether - 1);
        vm.expectRevert("MemberRegistry: gas out of range");
        registry.setNewSarrafGas(1_000 ether + 1);
        registry.setNewSarrafGas(50 ether);
        vm.stopPrank();
        assertEq(registry.newSarrafGas(), 50 ether);
    }

    // ------------------------------------------- draining Dovizir's gas

    /// Fake sarraf `i`: opens with the least possible, adds one account, and
    /// takes its gas back, so that Dovizir would have to pay.
    function _fake(uint256 i) internal returns (address sarraf, address account) {
        sarraf = address(uint160(0xFA4E0000 + i));
        account = vm.addr(0xBAD0000 + i);
        _open(sarraf);
        _join(sarraf, account, 0xBAD0000 + i);
        uint256 all = pm.withdrawable(sarraf);
        vm.prank(sarraf);
        pm.withdraw(payable(makeAddr("out")), all);
    }

    function _leaveOp(address who) internal view returns (UserOperation memory) {
        return _op(who, _exec(address(registry), 0, abi.encodeWithSignature("leave(address)", address(0))));
    }

    /// 300 fake sarrafs over 3 days: what they get together is what ONE gets.
    function test_attack_manyFakeSarrafs_shareOneBudget() public {
        pm.deposit{value: 100 ether}();
        uint256 n = 300;
        address[] memory accounts = new address[](n);
        for (uint256 i; i < n; ++i) {
            (, accounts[i]) = _fake(i);
        }
        uint256 perDay = pm.SECURITY_OPS_PER_DAY();
        uint256 used;
        for (uint256 day; day < 3; ++day) {
            for (uint256 i; i < n; ++i) {
                try this.runOp(_leaveOp(accounts[i])) {
                    ++used;
                } catch {}
            }
            vm.warp((block.timestamp / 1 days + 1) * 1 days);
        }
        assertGt(used, 0, "the budget exists");
        assertLe(used, 2 * 3 * perDay, "bounded in total");

        // An honest sarraf's members are not in that budget.
        uint256 left = pm.withdrawable(sarrafA);
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), left);
        _run(_leaveOp(memberA1));
    }

    /// The same for moves, which the maintainer also pays when no tank can.
    function test_attack_manyFakeSarrafs_moves_shareOneBudget() public {
        pm.deposit{value: 100 ether}();
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        uint256 used;
        for (uint256 i; i < 150; ++i) {
            (address sarraf, address account) = _fake(i);
            vm.prank(sarraf);
            pool.issue(account, 1e6);
            bytes memory call_ = abi.encodeWithSignature("migrate(address,address,uint256)", sarraf, sarrafB, 1e6);
            try this.runOp(_op(account, _exec(address(pool), 0, call_))) {
                ++used;
            } catch {}
        }
        assertGt(used, 0);
        assertLe(used, 2 * pm.MOVES_PER_DAY());
    }

    function runOp(UserOperation memory op) external {
        require(msg.sender == address(this));
        (bytes memory ctx, uint256 vd) = ep.validate(pm, op);
        require(vd >> 208 <= block.timestamp, "not today");
        ep.settle(pm, 0, op, ctx, GAS_USED);
    }

    /// Members dropped by fake sarrafs do not fall into the departed members'
    /// budget, which honest people need.
    function test_attack_droppedMembers_stayInTheSharedBudget() public {
        (address sarraf, address account) = _fake(1);
        vm.prank(sarraf);
        registry.removeMember(account);
        assertEq(registry.budgetOf(account, true), registry.NEW_SARRAFS());
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        assertTrue(registry.budgetOf(memberA1, true) != registry.NEW_SARRAFS());
    }

    /// Nor can a fake sarraf's member use up a certified sarraf's budget by
    /// moving a little of its hawala about.
    function test_attack_noneReachesACertifiedSarrafsBudget() public {
        (, address account) = _fake(1);
        assertEq(registry.budgetOf(account, true), registry.NEW_SARRAFS());
        assertTrue(registry.budgetOf(memberA1, true) != registry.NEW_SARRAFS());
        // What its own sarraf's tank pays is not taken from the shared budget.
        assertTrue(registry.budgetOf(account, false) != registry.NEW_SARRAFS());
    }
}
