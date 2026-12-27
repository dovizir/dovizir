// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

/// Mirrors Coinbase Smart Wallet v1.1 MultiOwnable semantics that the module
/// relies on (owners as bytes, onlyOwner = an address owner or self, removal
/// by (index, bytes), last owner protected). The fork test pins the real one.
contract MockSmartAccount {
    mapping(uint256 => bytes) internal _owners;
    mapping(bytes => bool) internal _isOwner;
    uint256 public nextOwnerIndex;
    uint256 public ownerCount;
    uint256 public executed; // any call to execute = funds moved

    constructor(bytes[] memory owners) {
        for (uint256 i; i < owners.length; ++i) _add(owners[i]);
    }

    modifier onlyOwner() {
        require(_isOwner[abi.encode(msg.sender)] || msg.sender == address(this), "Unauthorized");
        _;
    }

    function _add(bytes memory o) internal {
        require(!_isOwner[o], "AlreadyOwner");
        _isOwner[o] = true;
        _owners[nextOwnerIndex++] = o;
        ownerCount++;
    }

    function addOwnerPublicKey(bytes32 x, bytes32 y) external onlyOwner { _add(abi.encode(x, y)); }
    function addOwnerAddress(address a) external onlyOwner { _add(abi.encode(a)); }

    function removeOwnerAtIndex(uint256 index, bytes calldata owner) external onlyOwner {
        require(ownerCount > 1, "LastOwner");
        require(keccak256(_owners[index]) == keccak256(owner) && owner.length > 0, "WrongOwnerAtIndex");
        delete _isOwner[owner];
        delete _owners[index];
        ownerCount--;
    }

    function ownerAtIndex(uint256 i) external view returns (bytes memory) { return _owners[i]; }
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool) { return _isOwner[abi.encode(x, y)]; }
    function isOwnerBytes(bytes memory o) external view returns (bool) { return _isOwner[o]; }
    function isOwnerAddress(address a) external view returns (bool) { return _isOwner[abi.encode(a)]; }
    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xf23a6e61;
    }
    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return 0xbc197c81;
    }

    function execute(address, uint256, bytes calldata) external onlyOwner { executed++; }
}

contract RecoveryModuleTest is ArmBase {
    RecoveryModule internal rec;
    MockSmartAccount internal acct;
    bytes32 constant OLD_X = bytes32(uint256(0xA1)); bytes32 constant OLD_Y = bytes32(uint256(0xA2));
    bytes32 constant NEW_X = bytes32(uint256(0xB1)); bytes32 constant NEW_Y = bytes32(uint256(0xB2));

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry, address(this), address(0));
        bytes[] memory owners = new bytes[](3);
        owners[0] = abi.encode(OLD_X, OLD_Y);              // phone passkey
        owners[1] = abi.encode(bytes32(uint256(0xC1)), bytes32(uint256(0xC2))); // 2nd device
        owners[2] = abi.encode(address(rec));              // the module
        acct = new MockSmartAccount(owners);
        _certify(sarrafA);
        _addMember(sarrafA, address(acct));
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA); // the account's opt-in (onboarding batch)
    }

    function _initiate() internal returns (uint256 t0) {
        t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(address(acct), NEW_X, NEW_Y);
    }

    function test_fullRecovery_rotatesKeys_neverMovesFunds() public {
        uint256 t0 = _initiate();
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct)); // anyone may execute
        assertTrue(acct.isOwnerPublicKey(NEW_X, NEW_Y), "new passkey added");
        assertFalse(acct.isOwnerPublicKey(OLD_X, OLD_Y), "lost phone removed");
        assertFalse(acct.isOwnerPublicKey(bytes32(uint256(0xC1)), bytes32(uint256(0xC2))), "all other passkeys removed");
        assertTrue(acct.isOwnerBytes(abi.encode(address(rec))), "module stays for next time");
        assertEq(acct.executed(), 0, "recovery never executes calls on the account");
    }

    function test_onlyTheAccountsOwnSarraf_canInitiate() public {
        _certify(sarrafB);
        vm.prank(sarrafB);
        vm.expectRevert(bytes("Recovery: not the account's sarraf"));
        rec.initiate(address(acct), NEW_X, NEW_Y);
        vm.prank(attacker);
        vm.expectRevert(bytes("Recovery: not the account's sarraf"));
        rec.initiate(address(acct), NEW_X, NEW_Y);
    }

    function test_nonMember_cannotBeRecovered() public {
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: not the account's sarraf"));
        rec.initiate(outsider, NEW_X, NEW_Y);
    }

    function test_delay_isEnforced_notAdvisory() public {
        uint256 t0 = _initiate();
        vm.warp(t0 + 72 hours - 1);
        vm.expectRevert(bytes("Recovery: delay not over"));
        rec.execute(address(acct));
    }

    function test_owner_canCancel_duringDelay() public {
        uint256 t0 = _initiate();
        vm.warp(t0 + 71 hours);
        vm.prank(address(acct)); // a userop signed by any current passkey
        rec.cancel(address(acct));
        vm.warp(t0 + 73 hours);
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
        assertTrue(acct.isOwnerPublicKey(OLD_X, OLD_Y));
    }

    function test_strangers_cannotCancel() public {
        _initiate();
        vm.prank(attacker);
        vm.expectRevert(bytes("Recovery: not allowed"));
        rec.cancel(address(acct));
    }

    function test_reinitiate_restartsTheClock() public {
        uint256 t0 = _initiate();
        vm.warp(t0 + 70 hours);
        vm.prank(sarrafA);
        rec.initiate(address(acct), NEW_X, NEW_Y);
        vm.warp(t0 + 73 hours); // only 3h after the second request
        vm.expectRevert(bytes("Recovery: delay not over"));
        rec.execute(address(acct));
    }

    function test_executeTwice_reverts() public {
        uint256 t0 = _initiate();
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct));
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
    }

    function test_emptyKey_rejected() public {
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: empty key"));
        rec.initiate(address(acct), bytes32(0), bytes32(0));
    }

    /// An account whose passkey is lost AND whose only other owner is the
    /// module still ends with exactly the new passkey + module.
    function test_singlePasskeyAccount() public {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        owners[1] = abi.encode(address(rec));
        MockSmartAccount solo = new MockSmartAccount(owners);
        _addMember(sarrafA, address(solo));
        vm.prank(address(solo));
        rec.setRecoverer(sarrafA);
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(address(solo), NEW_X, NEW_Y);
        vm.warp(t0 + 72 hours);
        rec.execute(address(solo));
        assertEq(solo.ownerCount(), 2);
        assertTrue(solo.isOwnerPublicKey(NEW_X, NEW_Y));
        assertFalse(solo.isOwnerPublicKey(OLD_X, OLD_Y));
    }

    /// Accounts created WITHOUT the module as owner cannot be recovered —
    /// recovery is opt-in at account creation, never imposed later.
    function test_accountWithoutModule_isNotRecoverable() public {
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        MockSmartAccount plain = new MockSmartAccount(owners);
        _addMember(sarrafA, address(plain));
        vm.prank(address(plain));
        rec.setRecoverer(sarrafA);
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(address(plain), NEW_X, NEW_Y);
        vm.warp(t0 + 72 hours);
        vm.expectRevert(bytes("Unauthorized"));
        rec.execute(address(plain));
    }

    // ------------------------------------------- review B (2026-12-05) regressions

    /// F4: being the account's MemberRegistry sarraf is not enough — the
    /// account must have chosen it (a rival that sponsors an unsponsored
    /// account cannot start a takeover).
    function test_F4_sarrafNotChosenByAccount_cannotInitiate() public {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        owners[1] = abi.encode(address(rec));
        MockSmartAccount victim = new MockSmartAccount(owners);
        _addMember(sarrafA, address(victim)); // no setRecoverer
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: not chosen by the account"));
        rec.initiate(address(victim), NEW_X, NEW_Y);
    }

    /// F2: a planted ADDRESS owner does not survive recovery; only the
    /// module and the new passkey remain.
    function test_F2_addressOwnerBackdoor_removedByRecovery() public {
        address thief = makeAddr("thief");
        vm.prank(address(acct));
        acct.addOwnerAddress(thief);
        uint256 t0 = _initiate();
        vm.warp(t0 + 72 hours);
        rec.execute(address(acct));
        assertFalse(acct.isOwnerBytes(abi.encode(thief)), "backdoor address owner removed");
        assertTrue(acct.isOwnerBytes(abi.encode(address(rec))), "module kept");
        assertTrue(acct.isOwnerPublicKey(NEW_X, NEW_Y));
        assertEq(acct.ownerCount(), 2);
    }

    /// F3: owner-index inflation cannot brick recovery — execute is chunked
    /// and resumable, and cancel is closed once execution has begun.
    function test_F3_manyOwnerSlots_executeIsResumable() public {
        uint256 extra = rec.CHUNK() * 2 + 10;
        vm.startPrank(address(acct));
        for (uint256 i; i < extra; ++i) acct.addOwnerAddress(address(uint160(0x10000 + i)));
        vm.stopPrank();
        uint256 t0 = _initiate();
        vm.warp(t0 + 72 hours);
        assertFalse(rec.execute(address(acct)), "first chunk");
        vm.prank(address(acct));
        vm.expectRevert(bytes("Recovery: executing"));
        rec.cancel(address(acct));
        uint256 calls = 1;
        while (!rec.execute(address(acct))) calls++;
        assertEq(calls + 1, 3, "three chunks");
        assertEq(acct.ownerCount(), 2, "only module + new key remain");
        assertEq(rec.requestOf(address(acct)).readyAt, 0, "request cleared");
    }

    function test_F4_setRecoverer_isPerAccount() public {
        vm.prank(sarrafA);
        rec.setRecoverer(sarrafB); // sets sarrafA's OWN recoverer, not acct's
        assertEq(rec.recovererOf(address(acct)), sarrafA);
    }

    // ------------------------------------- decision 2026-12: certification gate

    function _mockDecertify(address sarraf) internal {
        // Decertification is routine (the TWAB floor grows with TVL); model it
        // directly so the test pins the module, not the registry's math.
        vm.mockCall(
            address(sarrafRegistry), abi.encodeWithSignature("isCertified(address)", sarraf), abi.encode(false)
        );
        assertFalse(sarrafRegistry.isCertified(sarraf));
    }

    function test_decertifiedSarraf_cannotStartRecovery() public {
        _mockDecertify(sarrafA);
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: sarraf not certified"));
        rec.initiate(address(acct), NEW_X, NEW_Y);
    }

    function test_decertifiedSarraf_cannotRestartPendingRecovery() public {
        _initiate();
        _mockDecertify(sarrafA);
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Recovery: sarraf not certified"));
        rec.initiate(address(acct), NEW_X, NEW_Y); // no clock restart either
    }

    function test_pendingRecovery_stillExecutes_afterDecertification() public {
        uint256 t0 = _initiate();
        _mockDecertify(sarrafA);
        vm.warp(t0 + 72 hours);
        assertTrue(rec.execute(address(acct)), "lost-device member is not stranded");
        assertTrue(acct.isOwnerPublicKey(NEW_X, NEW_Y));
        assertFalse(acct.isOwnerPublicKey(OLD_X, OLD_Y));
    }

    function test_pendingRecovery_canStillBeVetoed_afterDecertification() public {
        _initiate();
        _mockDecertify(sarrafA);
        vm.prank(address(acct));
        rec.cancel(address(acct));
        assertEq(rec.requestOf(address(acct)).readyAt, 0);
    }

    function test_recertifiedSarraf_canInitiateAgain() public {
        _mockDecertify(sarrafA);
        vm.clearMockedCalls();
        _initiate();
        assertGt(rec.requestOf(address(acct)).readyAt, 0);
    }

    function test_module_readsSarrafRegistry_fromMemberRegistry() public view {
        assertEq(address(rec.sarrafRegistry()), address(sarrafRegistry));
    }
}
