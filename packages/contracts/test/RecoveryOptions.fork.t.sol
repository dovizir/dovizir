// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test, console2} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

interface ICbFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

interface ICbAccount {
    function addOwnerAddress(address a) external;
    function addOwnerPublicKey(bytes32 x, bytes32 y) external;
    function removeOwnerAtIndex(uint256 index, bytes calldata owner) external;
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
    function validateUserOp(UserOperation calldata op, bytes32 userOpHash, uint256 missing) external returns (uint256);
}

/// Against the REAL Coinbase Smart Wallet v1.1 on a Celo fork:
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-contract RecoveryOptionsFork -vv
/// (1) what a hardware wallet can and cannot do, (2) the no-words limit and
/// its gas cost with a real account.
contract RecoveryOptionsForkTest is Test {
    ICbFactory constant FACTORY = ICbFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    address constant ENTRYPOINT = 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    bool internal forked;

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forked = true;
        usdt = new MockUsdt();
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(dep), makeAddr("maintainer"), address(usdt));
    }

    function _account(address extra, uint256 nonce) internal returns (address) {
        bytes[] memory owners = new bytes[](extra == address(0) ? 2 : 3);
        owners[0] = abi.encode(bytes32(uint256(1)), bytes32(uint256(2)));
        owners[1] = abi.encode(address(v.recoveryModule));
        if (extra != address(0)) owners[2] = abi.encode(extra);
        return FACTORY.createAccount(owners, nonce);
    }

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodeWithSelector(bytes4(0), uint256(2), abi.encodePacked(r, s, vv));
    }

    /// CSW checks the RAW userOp hash. A hardware wallet only signs prefixed
    /// messages (EIP-191) or typed data, so its user operations never validate;
    /// a plain transaction from its address is accepted.
    function test_fork_hardwareWallet_cannotSignUserOps_butCanCallTheAccount() public {
        if (!forked) return vm.skip(true);
        (address hw, uint256 pk) = makeAddrAndKey("hardware");
        address acct = _account(hw, 11);
        UserOperation memory op;
        op.sender = acct;
        bytes32 h = keccak256("userOpHash");
        bytes32 prefixed = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));

        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, prefixed);
        op.signature = abi.encode(uint256(2), abi.encodePacked(r, s, vv));
        // SignatureWrapper is a struct: encode it as one tuple.
        op.signature = abi.encodePacked(uint256(32), op.signature);
        vm.prank(ENTRYPOINT);
        assertEq(ICbAccount(acct).validateUserOp(op, h, 0), 1, "a wallet-style signature fails");

        (vv, r, s) = vm.sign(pk, h);
        op.signature = abi.encodePacked(uint256(32), abi.encode(uint256(2), abi.encodePacked(r, s, vv)));
        vm.prank(ENTRYPOINT);
        assertEq(ICbAccount(acct).validateUserOp(op, h, 0), 0, "only a raw-hash signature passes");

        vm.prank(hw);
        ICbAccount(acct).addOwnerPublicKey(bytes32(uint256(5)), bytes32(uint256(6)));
        assertTrue(ICbAccount(acct).isOwnerPublicKey(bytes32(uint256(5)), bytes32(uint256(6))));
    }

    function test_fork_noWordsLimit_withARealAccount_andItsGas() public {
        if (!forked) return vm.skip(true);
        address acct = _account(address(0), 12);
        address desk = _account(address(0), 13);
        (address words, uint256 pk) = makeAddrAndKey("words");
        _addWords(desk, words, pk);
        usdt.mint(desk, 100_000e6);
        vm.startPrank(desk);
        usdt.approve(address(v.pool), type(uint256).max);
        v.pool.deposit(100_000e6);
        vm.warp(block.timestamp + 7 days);
        Business.evaluate(v.sarrafRegistry);
        v.memberRegistry.addMember(acct);
        vm.expectRevert(bytes("IouToken: recovery words needed"));
        v.pool.issue(acct, 1_000e6);
        v.pool.issue(acct, 100e6);
        vm.stopPrank();
        address other = _account(address(0), 14);
        uint256 id = uint256(uint160(desk));
        uint256 under = _checkGas(acct, 999e6);
        _addWords(acct, words, pk);
        uint256 over = _checkGas(acct, 50_000e6);
        console2.log("limit check, under 1,000 (no call):          ", under);
        console2.log("limit check, 1,000+ on a real Coinbase account:", over);
        vm.prank(desk);
        v.pool.issue(acct, 50_000e6);
        vm.prank(acct);
        v.iou.safeTransferFrom(acct, other, id, 100e6, "");
    }

    /// Gas of the question IouToken asks on every receipt, with cold slots.
    function _checkGas(address to, uint256 amount) internal returns (uint256 used) {
        vm.cool(address(v.iou));
        vm.cool(address(v.recoveryModule));
        vm.cool(to);
        uint256 g = gasleft();
        v.iou.canReceive(to, amount);
        used = g - gasleft();
    }

    function _addWords(address acct, address words, uint256 pk) internal {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, v.recoveryModule.backupDigest(acct, 1));
        vm.startPrank(acct);
        ICbAccount(acct).addOwnerAddress(words);
        v.recoveryModule.setBackupKey(1, words, abi.encodePacked(r, s, vv));
        vm.stopPrank();
    }
}
