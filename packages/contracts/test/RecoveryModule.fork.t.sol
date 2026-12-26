// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

interface ICoinbaseFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

interface ICoinbaseAccount {
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
    function isOwnerAddress(address a) external view returns (bool);
    function ownerCount() external view returns (uint256);
}

/// The RecoveryModule against the REAL Coinbase Smart Wallet v1.1 on a Celo
/// fork — the mock in RecoveryModule.t.sol only mirrors its semantics.
///   FORK_RPC=https://forno.celo.org forge test --match-contract RecoveryFork
contract RecoveryForkTest is ArmBase {
    ICoinbaseFactory constant FACTORY = ICoinbaseFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    RecoveryModule internal rec;
    bytes32 constant OLD_X = bytes32(uint256(0xA1)); bytes32 constant OLD_Y = bytes32(uint256(0xA2));
    bytes32 constant NEW_X = bytes32(uint256(0xB1)); bytes32 constant NEW_Y = bytes32(uint256(0xB2));
    bool internal forked;

    function setUp() public override {
        string memory rpc = vm.envOr("FORK_RPC", vm.envOr("FORK_RPC_BASE", string("")));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("FORK_BLOCK", uint256(0)); // pin to dodge public-RPC tip glitches
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forked = true;
        super.setUp();
        rec = new RecoveryModule(registry, address(this), address(0));
        _certify(sarrafA);
    }

    function test_fork_realCoinbaseAccount_recovers() public {
        if (!forked) { vm.skip(true); return; }
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        owners[1] = abi.encode(address(rec));
        address acct = FACTORY.createAccount(owners, 0);
        _addMember(sarrafA, acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);

        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(acct, NEW_X, NEW_Y);
        vm.warp(t0 + 72 hours);
        rec.execute(acct);

        ICoinbaseAccount a = ICoinbaseAccount(acct);
        assertTrue(a.isOwnerPublicKey(NEW_X, NEW_Y), "new passkey owns the real account");
        assertFalse(a.isOwnerPublicKey(OLD_X, OLD_Y), "lost passkey removed");
        assertTrue(a.isOwnerAddress(address(rec)), "module remains");
        assertEq(a.ownerCount(), 2);
    }

    function test_fork_accountWithoutModule_cannotBeRotated() public {
        if (!forked) { vm.skip(true); return; }
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(OLD_X, OLD_Y);
        address acct = FACTORY.createAccount(owners, 1);
        _addMember(sarrafA, acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(sarrafA);
        rec.initiate(acct, NEW_X, NEW_Y);
        vm.warp(t0 + 72 hours);
        vm.expectRevert(); // Coinbase's Unauthorized()
        rec.execute(acct);
    }
}
