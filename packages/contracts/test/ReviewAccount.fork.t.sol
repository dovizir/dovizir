// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

interface IEP {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
    function balanceOf(address) external view returns (uint256);
}
interface IFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}
interface ICb {
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
    function isOwnerAddress(address a) external view returns (bool);
    function addOwnerAddress(address a) external;
    function removeOwnerAtIndex(uint256 i, bytes calldata o) external;
    function nextOwnerIndex() external view returns (uint256);
    function execute(address t, uint256 v, bytes calldata d) external;
}

/// Regressions for the 2026-12-05 adversarial review B (account lens), on the
/// real EntryPoint v0.6 + Coinbase Smart Wallet with DeployV1 parameters.
contract ReviewAccountForkTest is Test {
    IEP constant EP = IEP(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    IFactory constant FACTORY = IFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    bytes4 constant EXECUTE = 0xb61d27f6;

    struct SignatureWrapper { uint256 ownerIndex; bytes signatureData; }

    bool forked;
    DeployV1 dep;
    DeployV1.V1 v;
    MockUsdt usdt;
    address maintainer = makeAddr("maintainer");
    address sarraf = makeAddr("sarraf");
    address sarraf2 = makeAddr("sarraf2");

    function _certify(address s) internal {
        usdt.mint(s, 100_000e6);
        vm.startPrank(s);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
    }

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", vm.envOr("FORK_RPC_BASE", string("")));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc); else vm.createSelectFork(rpc, b);
        forked = true;
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        vm.deal(maintainer, 10 ether);
        vm.startPrank(maintainer);
        v.paymaster.deposit{value: 5 ether}();
        v.paymaster.addStake{value: 0.1 ether}(1 days);
        vm.stopPrank();
        _certify(sarraf);
        _certify(sarraf2);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        vm.prank(sarraf2);
        v.sarrafRegistry.evaluate();
        assertTrue(v.sarrafRegistry.isCertified(sarraf2));
    }

    function _op(address acct, uint256 pk, uint256 nonce, bytes memory callData)
        internal view returns (UserOperation memory op)
    {
        op.sender = acct;
        op.nonce = nonce;
        op.callData = callData;
        op.callGasLimit = 100_000;
        op.verificationGasLimit = 150_000;
        op.preVerificationGas = 100_000;
        op.maxFeePerGas = dep.maxFeePerGas();
        op.maxPriorityFeePerGas = dep.maxPriorityFeePerGas();
        op.paymasterAndData = abi.encodePacked(address(v.paymaster));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    function _acct(address eoa, bool withPasskey, bytes32 px, bytes32 py) internal returns (address) {
        bytes[] memory owners = new bytes[](withPasskey ? 3 : 2);
        owners[0] = abi.encode(eoa);
        owners[1] = abi.encode(address(v.recoveryModule));
        if (withPasskey) owners[2] = abi.encode(px, py);
        return FACTORY.createAccount(owners, 0);
    }

    /// F1 (fixed): the veto exemption is reserved per account in validation:
    /// one pending request sponsors at most 2 × CANCELS_PER_DAY ops in a bundle.
    function test_F1_cancelExemption_boundedInOneBundle() public {
        if (!forked) { vm.skip(true); return; }
        (address eoa, uint256 pk) = makeAddrAndKey("attacker-account-owner");
        address acct = _acct(eoa, false, 0, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        vm.prank(sarraf);
        v.recoveryModule.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2)));
        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        uint256 cap = 2 * v.paymaster.CANCELS_PER_DAY();
        UserOperation[] memory ops = new UserOperation[](cap + 1);
        for (uint256 i; i < cap + 1; ++i) ops[i] = _op(acct, pk, uint256(i) << 64, cd);
        vm.prank(eoa, eoa);
        vm.expectRevert(); // AA33 Paymaster: daily quota
        EP.handleOps(ops, payable(makeAddr("attacker-beneficiary")));
    }

    /// F2 (fixed): a sponsored addOwnerAddress is refused; a self-funded one
    /// does not survive recovery (every owner but the module + new key goes).
    function test_F2_addressOwnerBackdoor_refusedAndRemovedByRecovery() public {
        if (!forked) { vm.skip(true); return; }
        (address eoa, uint256 pk) = makeAddrAndKey("stolen-device-key");
        (address backdoor,) = makeAddrAndKey("thief-backdoor");
        bytes32 px = keccak256("victim-passkey-x"); bytes32 py = keccak256("victim-passkey-y");
        address acct = _acct(eoa, true, px, py);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = _op(acct, pk, 0, abi.encodeWithSelector(EXECUTE, acct, 0, abi.encodeCall(ICb.addOwnerAddress, (backdoor))));
        vm.prank(eoa, eoa);
        vm.expectRevert(); // AA33 Paymaster: target not allowed
        EP.handleOps(ops, payable(makeAddr("bundler")));
        vm.prank(acct); // the thief pays gas himself
        ICb(acct).addOwnerAddress(backdoor);

        bytes32 nx = keccak256("new-x"); bytes32 ny = keccak256("new-y");
        vm.prank(sarraf);
        v.recoveryModule.initiate(acct, nx, ny);
        vm.warp(vm.getBlockTimestamp() + 72 hours);
        assertTrue(v.recoveryModule.execute(acct));
        assertTrue(ICb(acct).isOwnerPublicKey(nx, ny));
        assertFalse(ICb(acct).isOwnerPublicKey(px, py), "old passkey gone");
        assertFalse(ICb(acct).isOwnerAddress(backdoor), "backdoor removed");
        assertFalse(ICb(acct).isOwnerAddress(eoa), "stolen key removed");
        assertTrue(ICb(acct).isOwnerAddress(address(v.recoveryModule)), "module kept");
    }

    /// F3 (fixed): owner-index inflation cannot brick recovery — execute is
    /// chunked; every call stays far below the block gas limit.
    function test_F3_ownerIndexInflation_recoveryCompletesInChunks() public {
        if (!forked) { vm.skip(true); return; }
        bytes32 px = keccak256("px"); bytes32 py = keccak256("py");
        address acct = _acct(address(0xE0A), true, px, py);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        for (uint256 i; i < 600; ++i) {
            vm.prank(acct);
            ICb(acct).addOwnerAddress(address(uint160(0x1000 + i)));
        }
        vm.prank(sarraf);
        v.recoveryModule.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        vm.warp(vm.getBlockTimestamp() + 72 hours);
        uint256 calls;
        bool done;
        while (!done) {
            uint256 g = gasleft();
            done = v.recoveryModule.execute(acct);
            assertLt(g - gasleft(), 10_000_000, "one chunk well under the block limit");
            calls++;
        }
        assertEq(calls, 3);
        assertTrue(ICb(acct).isOwnerPublicKey(bytes32(uint256(7)), bytes32(uint256(8))));
        assertFalse(ICb(acct).isOwnerPublicKey(px, py));
    }

    /// F4 (fixed): a rival sarraf that sponsors an unsponsored account cannot
    /// initiate — the account never chose it.
    function test_F4_rivalSarraf_cannotInitiate() public {
        if (!forked) { vm.skip(true); return; }
        bytes32 px = keccak256("vpx"); bytes32 py = keccak256("vpy");
        address acct = _acct(address(0xE0B), true, px, py);
        vm.startPrank(sarraf2);
        v.memberRegistry.addMember(acct);
        vm.expectRevert(bytes("Recovery: not chosen by the account"));
        v.recoveryModule.initiate(acct, bytes32(uint256(0xa)), bytes32(uint256(0xb)));
        vm.stopPrank();
    }

    /// F6: the orphan is fixed (resolves to nobody); handle burn by a sybil
    /// claim+release is KNOWN, LOW, accepted for v1 (reserved names = v1.1).
    function test_F6_orphanStopsResolving_burnIsKnown() public {
        if (!forked) { vm.skip(true); return; }
        address squatter = makeAddr("squatter");
        vm.prank(sarraf2);
        v.memberRegistry.addMember(squatter);
        vm.startPrank(squatter);
        v.handleRegistry.claim("some-shop");
        v.handleRegistry.release();
        vm.stopPrank();
        assertTrue(v.handleRegistry.retired(keccak256("some-shop")), "known: burned forever");
        address m = makeAddr("m");
        vm.prank(sarraf);
        v.memberRegistry.addMember(m);
        vm.prank(m);
        v.handleRegistry.claim("bank-melli");
        vm.prank(sarraf);
        v.memberRegistry.removeMember(m);
        assertEq(v.handleRegistry.resolve("bank-melli"), address(0), "orphan no longer takes payments");
    }
}
