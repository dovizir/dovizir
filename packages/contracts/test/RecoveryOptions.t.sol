// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// Dovizir (phone + email) recovery, how it coexists with sarraf recovery, and
/// the register of self-held backup keys.
contract RecoveryOptionsTest is ArmBase {
    RecoveryModule internal rec;
    MockSmartAccount internal acct;
    address internal boss = makeAddr("maintainer");
    address internal signer = makeAddr("recoverySigner");
    bytes32 constant OLD_X = bytes32(uint256(0xA1));
    bytes32 constant OLD_Y = bytes32(uint256(0xA2));
    bytes32 constant S_X = bytes32(uint256(0xB1));
    bytes32 constant S_Y = bytes32(uint256(0xB2));
    bytes32 constant D_X = bytes32(uint256(0xD1));
    bytes32 constant D_Y = bytes32(uint256(0xD2));

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry, boss, signer);
        registry.initRecovery(address(rec));
        acct = _account();
        _certify(sarrafA);
        _addMember(sarrafA, address(acct));
        vm.startPrank(address(acct));
        rec.setRecoverer(sarrafA);
        rec.setDovizirRecovery(true);
        vm.stopPrank();
    }

    function _account() internal returns (MockSmartAccount) {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        owners[1] = abi.encode(address(rec));
        return new MockSmartAccount(owners);
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _dovizir() internal {
        vm.prank(signer);
        rec.initiateDovizir(address(acct), D_X, D_Y);
    }

    function _sarraf() internal {
        vm.prank(sarrafA);
        rec.initiate(address(acct), S_X, S_Y);
    }

    function _sReady() internal view returns (uint256) {
        return rec.requestOf(address(acct)).readyAt;
    }

    function _dReady() internal view returns (uint256) {
        return rec.dovizirRequestOf(address(acct)).readyAt;
    }

    // ------------------------------------------------------------- gates

    function test_dovizir_offByDefault() public {
        MockSmartAccount other = _account();
        vm.prank(signer);
        vm.expectRevert(bytes("Recovery: not chosen by the account"));
        rec.initiateDovizir(address(other), D_X, D_Y);
    }

    function test_onlyTheDedicatedKey_initiates_notTheMaintainer() public {
        vm.prank(boss);
        vm.expectRevert(bytes("Recovery: not the Dovizir key"));
        rec.initiateDovizir(address(acct), D_X, D_Y);
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: not the Dovizir key"));
        rec.initiateDovizir(address(acct), D_X, D_Y);
    }

    function test_unsetKey_featureIsOff() public {
        vm.prank(boss);
        rec.setDovizirRecoverer(address(0));
        vm.prank(address(0));
        vm.expectRevert(bytes("Recovery: not chosen by the account"));
        rec.initiateDovizir(address(0xBEEF), D_X, D_Y);
        vm.prank(signer);
        vm.expectRevert(bytes("Recovery: not the Dovizir key"));
        rec.initiateDovizir(address(acct), D_X, D_Y);
    }

    function test_onlyMaintainer_replacesTheKey() public {
        vm.prank(signer);
        vm.expectRevert(bytes("Recovery: not maintainer"));
        rec.setDovizirRecoverer(attacker);
    }

    function test_sevenDays_andFullRotation() public {
        uint256 t0 = _now();
        _dovizir();
        vm.warp(t0 + 7 days - 1);
        vm.expectRevert(bytes("Recovery: delay not over"));
        rec.executeDovizir(address(acct));
        vm.warp(t0 + 7 days);
        assertTrue(rec.executeDovizir(address(acct)));
        assertTrue(acct.isOwnerPublicKey(D_X, D_Y));
        assertFalse(acct.isOwnerPublicKey(OLD_X, OLD_Y));
        assertEq(acct.ownerCount(), 2);
        assertEq(acct.executed(), 0, "never moves funds");
        assertEq(_dReady(), 0);
    }

    function test_owner_cancels_optOut_cancels_andNoRearm() public {
        uint256 t0 = _now();
        _dovizir();
        vm.startPrank(address(acct));
        rec.setDovizirRecovery(false);
        rec.setDovizirRecovery(true);
        vm.stopPrank();
        vm.warp(t0 + 8 days);
        vm.expectRevert(bytes("Recovery: no request"));
        rec.executeDovizir(address(acct));
        _dovizir();
        vm.prank(address(acct));
        rec.cancel(address(acct));
        assertEq(_dReady(), 0);
    }

    function test_strangers_cannotCancel_andRecoverersOnlyTheirOwn() public {
        _sarraf();
        _dovizir();
        vm.prank(attacker);
        vm.expectRevert(bytes("Recovery: not allowed"));
        rec.cancel(address(acct));
        vm.prank(sarrafA);
        rec.cancel(address(acct));
        assertEq(_sReady(), 0);
        assertGt(_dReady(), 0, "the sarraf cannot withdraw Dovizir's request");
        _sarraf();
        vm.prank(signer);
        rec.cancel(address(acct));
        assertEq(_dReady(), 0);
        assertGt(_sReady(), 0, "nor Dovizir the sarraf's");
    }

    function test_owner_cancel_dropsBoth() public {
        _sarraf();
        _dovizir();
        vm.prank(address(acct));
        rec.cancel(address(acct));
        assertEq(_sReady() + _dReady(), 0);
        assertEq(rec.vetoableReadyAt(address(acct)), 0);
    }

    function test_replacedKey_cannotExecute() public {
        uint256 t0 = _now();
        _dovizir();
        vm.prank(boss);
        rec.setDovizirRecoverer(makeAddr("newSigner"));
        vm.warp(t0 + 7 days);
        vm.expectRevert(bytes("Recovery: key replaced"));
        rec.executeDovizir(address(acct));
    }

    function test_dailyLimit() public {
        for (uint256 i; i < 5; ++i) _dovizir();
        vm.prank(signer);
        vm.expectRevert(bytes("Recovery: daily initiation limit"));
        rec.initiateDovizir(address(acct), D_X, D_Y);
        vm.warp(_now() + 1 days);
        _dovizir();
    }

    // ------------------------------------------------------- coexistence

    function test_sarrafFiledSecond_cannotOvertakeDovizir() public {
        uint256 t0 = _now();
        _dovizir();
        _sarraf();
        assertEq(_dReady(), t0 + 7 days, "earlier request is not touched");
        assertEq(_sReady(), t0 + 7 days + 72 hours, "queued behind it");
        vm.warp(t0 + 7 days);
        vm.expectRevert(bytes("Recovery: delay not over"));
        rec.execute(address(acct));
        rec.executeDovizir(address(acct));
        assertTrue(acct.isOwnerPublicKey(D_X, D_Y));
        assertEq(_sReady(), 0, "the loser is dropped");
    }

    function test_dovizirFiledSecond_doesNotShortenOrDelayTheSarraf() public {
        uint256 t0 = _now();
        _sarraf();
        _dovizir();
        assertEq(_sReady(), t0 + 72 hours);
        assertEq(_dReady(), t0 + 7 days, "its own delay is already longer");
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct));
        assertTrue(acct.isOwnerPublicKey(S_X, S_Y));
        assertEq(_dReady(), 0);
    }

    function test_lateDovizir_waitsBehindAnOldSarrafRequest() public {
        uint256 t0 = _now();
        _sarraf();
        vm.warp(t0 + 72 hours);
        _dovizir();
        assertEq(_dReady(), t0 + 72 hours + 7 days);
    }

    function test_refiling_onlyDelaysTheRefiler() public {
        uint256 t0 = _now();
        _sarraf();
        uint256 s = _sReady();
        vm.warp(t0 + 1 days);
        _dovizir();
        vm.warp(t0 + 2 days);
        _dovizir();
        assertEq(_sReady(), s, "the sarraf's clock never moved");
    }

    function test_deadRequest_doesNotHoldTheQueue() public {
        _dovizir();
        vm.prank(boss);
        rec.setDovizirRecoverer(address(0));
        uint256 t0 = _now();
        _sarraf();
        assertEq(_sReady(), t0 + 72 hours);
    }

    function test_vetoable_isTheLatestPending() public {
        _sarraf();
        uint256 s = _sReady();
        assertEq(rec.vetoableReadyAt(address(acct)), s);
        _dovizir();
        assertEq(rec.vetoableReadyAt(address(acct)), _dReady());
    }

    function test_leavingTheSarraf_keepsDovizir() public {
        _dovizir();
        _sarraf();
        vm.prank(address(acct));
        registry.leave(address(0));
        assertEq(_sReady(), 0);
        assertGt(_dReady(), 0);
        assertTrue(rec.dovizirRecoveryOf(address(acct)));
    }

    // ------------------------------------------------------- backup keys

    function _proof(uint256 pk, address account, uint8 kind) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rec.backupDigest(account, kind));
        return abi.encodePacked(r, s, v);
    }

    function test_backupKey_needsTheKeysOwnSignature_forThisAccount() public {
        (address k, uint256 pk) = makeAddrAndKey("words");
        bytes memory proof = _proof(pk, address(acct), 1);
        vm.prank(attacker);
        vm.expectRevert(bytes("Recovery: bad proof"));
        rec.setBackupKey(1, k, proof); // another account
        vm.prank(address(acct));
        vm.expectRevert(bytes("Recovery: bad proof"));
        rec.setBackupKey(2, k, proof); // another kind
        vm.prank(address(acct));
        rec.setBackupKey(1, k, proof);
        assertEq(rec.backupKeyOf(address(acct), 1), k);
        vm.prank(address(acct));
        rec.setBackupKey(1, address(0), "");
        assertEq(rec.backupKeyOf(address(acct), 1), address(0));
    }

    function test_backupKey_badInputs() public {
        vm.startPrank(address(acct));
        vm.expectRevert(bytes("Recovery: bad kind"));
        rec.setBackupKey(3, address(0), "");
        vm.expectRevert(bytes("Recovery: bad key"));
        rec.setBackupKey(1, address(rec), "");
        vm.expectRevert(bytes("Recovery: bad proof"));
        rec.setBackupKey(1, makeAddr("k"), hex"00");
        vm.stopPrank();
    }

    /// Recovery removes backup keys like every other owner (F2: a planted one
    /// must not survive); the record stays so the app can say so.
    function test_recovery_removesBackupKeys() public {
        (address k, uint256 pk) = makeAddrAndKey("words");
        vm.startPrank(address(acct));
        acct.addOwnerAddress(k);
        rec.setBackupKey(1, k, _proof(pk, address(acct), 1));
        vm.stopPrank();
        uint256 t0 = _now();
        _sarraf();
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct));
        assertFalse(acct.isOwnerBytes(abi.encode(k)));
        assertEq(rec.backupKeyOf(address(acct), 1), k);
    }
}
