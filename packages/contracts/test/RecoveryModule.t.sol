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

    function execute(address, uint256, bytes calldata) external onlyOwner { executed++; }
}

contract RecoveryModuleTest is ArmBase {
    RecoveryModule internal rec;
    MockSmartAccount internal acct;
    bytes32 constant OLD_X = bytes32(uint256(0xA1)); bytes32 constant OLD_Y = bytes32(uint256(0xA2));
    bytes32 constant NEW_X = bytes32(uint256(0xB1)); bytes32 constant NEW_Y = bytes32(uint256(0xB2));

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry);
        bytes[] memory owners = new bytes[](3);
        owners[0] = abi.encode(OLD_X, OLD_Y);              // phone passkey
        owners[1] = abi.encode(bytes32(uint256(0xC1)), bytes32(uint256(0xC2))); // 2nd device
        owners[2] = abi.encode(address(rec));              // the module
        acct = new MockSmartAccount(owners);
        _certify(sarrafA);
        _addMember(sarrafA, address(acct));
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
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(address(plain), NEW_X, NEW_Y);
        vm.warp(t0 + 72 hours);
        vm.expectRevert(bytes("Unauthorized"));
        rec.execute(address(plain));
    }
}
