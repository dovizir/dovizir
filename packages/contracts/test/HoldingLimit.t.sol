// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {AuthLib} from "dovizir-acceptance/AuthLib.sol";

/// No recovery words, under 1,000 hawala: on every way hawala can arrive.
contract HoldingLimitTest is ArmBase {
    RecoveryModule internal rec;
    MockSmartAccount internal acct;
    address internal words;
    uint256 internal wordsPk;
    uint256 internal idA;
    uint256 constant LIMIT = 1_000e6;
    bytes constant BLOCKED = "IouToken: recovery words needed";

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry, address(this), address(0));
        registry.initRecovery(address(rec));
        // The fixture's sarrafs are plain keys (no owners, so never any words):
        // exempt here only, so that there is float to hand out.
        address[] memory exempt = new address[](2);
        exempt[0] = sarrafA;
        exempt[1] = sarrafB;
        iou.initHoldingGate(address(rec), exempt);
        (words, wordsPk) = makeAddrAndKey("twelve words");
        acct = _account();
        _certify(sarrafA);
        _addMember(sarrafA, address(acct));
        idA = _id(sarrafA);
    }

    function _account() internal returns (MockSmartAccount) {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(bytes32(uint256(1)), bytes32(uint256(2)));
        owners[1] = abi.encode(address(rec));
        return new MockSmartAccount(owners);
    }

    function _setUpWords(MockSmartAccount a) internal {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(wordsPk, rec.backupDigest(address(a), 1));
        vm.startPrank(address(a));
        a.addOwnerAddress(words);
        rec.setBackupKey(1, words, abi.encodePacked(r, s, v));
        vm.stopPrank();
    }

    function _give(address to, uint256 amount) internal {
        vm.prank(sarrafA);
        pool.issue(to, amount);
    }

    function test_strictlyUnderTheLimit_withoutWords() public {
        _give(address(acct), LIMIT - 1);
        vm.prank(sarrafA);
        vm.expectRevert(BLOCKED);
        pool.issue(address(acct), 1);
    }

    function test_limitIsAcrossTranches_andCanReceiveSaysSo() public {
        _certify(sarrafB);
        _give(address(acct), 600e6);
        _addMember(sarrafB, memberA1);
        vm.prank(sarrafB);
        pool.issue(memberA1, 600e6);
        assertFalse(iou.canReceive(address(acct), 400e6));
        assertTrue(iou.canReceive(address(acct), 400e6 - 1));
        vm.prank(memberA1);
        vm.expectRevert(BLOCKED);
        iou.safeTransferFrom(memberA1, address(acct), _id(sarrafB), 400e6, "");
    }

    function test_plainKey_cannotReachTheLimit_byTransferBatchOrAuthorization() public {
        _give(address(acct), LIMIT - 1);
        _setUpWords(acct);
        _give(address(acct), 5_000e6);
        uint256[] memory ids = new uint256[](2);
        uint256[] memory amounts = new uint256[](2);
        ids[0] = idA;
        ids[1] = idA;
        amounts[0] = 500e6;
        amounts[1] = 500e6;
        vm.startPrank(address(acct));
        vm.expectRevert(BLOCKED);
        iou.safeTransferFrom(address(acct), outsider, idA, LIMIT, "");
        vm.expectRevert(BLOCKED);
        iou.safeBatchTransferFrom(address(acct), outsider, ids, amounts, "");
        iou.safeTransferFrom(address(acct), memberA1, idA, LIMIT - 1, "");
        vm.stopPrank();
        bytes32 nonce = keccak256("n");
        bytes memory sig = _sign(
            memberA1Pk,
            AuthLib.transferAuthDigest(address(iou), memberA1, outsider, idA, LIMIT - 1, 0, type(uint256).max, nonce)
        );
        iou.transferWithAuthorization(memberA1, outsider, idA, LIMIT - 1, 0, type(uint256).max, nonce, sig);
        nonce = keccak256("m");
        vm.prank(address(acct));
        iou.safeTransferFrom(address(acct), memberA1, idA, 1, "");
        sig = _sign(
            memberA1Pk,
            AuthLib.transferAuthDigest(address(iou), memberA1, outsider, idA, 1, 0, type(uint256).max, nonce)
        );
        vm.expectRevert(BLOCKED);
        iou.transferWithAuthorization(memberA1, outsider, idA, 1, 0, type(uint256).max, nonce, sig);
    }

    function test_deposit_reachingTheLimit_isRefused_withoutWords() public {
        MockSmartAccount desk = _account();
        usdt.mint(address(desk), 5_000e6);
        vm.startPrank(address(desk));
        usdt.approve(address(pool), type(uint256).max);
        pool.deposit(LIMIT - 1);
        vm.expectRevert(BLOCKED);
        pool.deposit(1);
        vm.stopPrank();
        _setUpWords(desk);
        vm.prank(address(desk));
        pool.deposit(4_000e6);
    }

    function test_migrate_intoTheLimit_isRefused() public {
        _setUpWords(acct);
        _give(address(acct), 2_000e6);
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        vm.prank(address(acct));
        acct.removeOwnerAtIndex(2, abi.encode(words));
        vm.mockCall(address(sarrafRegistry), abi.encodeWithSignature("isCertified(address)", sarrafA), abi.encode(false));
        vm.prank(address(acct));
        vm.expectRevert(BLOCKED);
        pool.migrate(sarrafA, sarrafB, 2_000e6);
    }

    /// Removing the key brings the limit back; what is held is never trapped.
    function test_removedKey_bringsTheLimitBack_butNeverTraps() public {
        _setUpWords(acct);
        _give(address(acct), 3_000e6);
        assertTrue(rec.hasRecoveryWords(address(acct)));
        vm.prank(address(acct));
        acct.removeOwnerAtIndex(2, abi.encode(words));
        assertFalse(rec.hasRecoveryWords(address(acct)));
        vm.prank(sarrafA);
        vm.expectRevert(BLOCKED);
        pool.issue(address(acct), 1);
        vm.prank(address(acct));
        iou.safeTransferFrom(address(acct), memberA1, idA, 100e6, "");
        vm.prank(address(acct));
        pool.redeem(sarrafA, 100e6);
    }

    function test_recovery_stripsTheWords_andTheLimitReturns() public {
        _setUpWords(acct);
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA);
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(address(acct), bytes32(uint256(7)), bytes32(uint256(8)));
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct));
        assertFalse(rec.hasRecoveryWords(address(acct)));
        assertFalse(iou.canReceive(address(acct), LIMIT));
    }

    function test_protocolContracts_areExempt() public view {
        assertTrue(iou.canReceive(address(vault), 1e15));
        assertTrue(iou.canReceive(address(pool), 1e15));
        assertFalse(iou.canReceive(address(usdt), LIMIT), "a contract without owners has no words");
    }

    function test_gate_setOnce_byDeployerOnly() public {
        address[] memory none = new address[](0);
        vm.expectRevert(bytes("IouToken: gate already set"));
        iou.initHoldingGate(address(rec), none);
        vm.prank(attacker);
        vm.expectRevert(bytes("IouToken: only deployer"));
        iou.initHoldingGate(address(rec), none);
    }
}
