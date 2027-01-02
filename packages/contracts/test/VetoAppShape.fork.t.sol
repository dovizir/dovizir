// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

interface IEPv06 {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
}

interface ICbFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

/// End to end on a Celo fork (real EntryPoint v0.6 + Coinbase Smart Wallet
/// v1.1, DeployV1's Celo caps): the veto op shaped exactly like the app's
/// (see VetoAppShape.t.sol for how) is sponsored AND lands, i.e. the padded
/// call gas is enough for RecoveryModule.cancel to cancel the request.
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-contract VetoAppShapeFork
contract VetoAppShapeForkTest is Test {
    IEPv06 constant EP = IEPv06(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    ICbFactory constant FACTORY = ICbFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    bytes4 constant EXECUTE = 0xb61d27f6;

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    bool forked;
    DeployV1 dep;
    DeployV1.V1 v;
    MockUsdt usdt;
    address maintainer = makeAddr("maintainer");
    address sarraf = makeAddr("sarraf");

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, b);
        forked = true;
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.deal(maintainer, 100 ether);
        vm.startPrank(maintainer);
        v.paymaster.deposit{value: 50 ether}();
        v.paymaster.addStake{value: 1 ether}(1 days);
        vm.stopPrank();
        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
    }

    function test_fork_appVeto_isSponsored_andCancelsTheRecovery() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (address eoa, uint256 pk) = makeAddrAndKey("member-device-key");
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(eoa);
        owners[1] = abi.encode(address(v.recoveryModule));
        address acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        vm.prank(sarraf);
        v.recoveryModule.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.prank(sarraf); // the classic attack: drop the member first
        v.memberRegistry.removeMember(acct);

        UserOperation memory op;
        op.sender = acct;
        op.callData = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), uint256(0), abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        // sponsor.ts on the measured Alto estimate (PVG 70,485 / VGL 123,834 / CGL 95,231)
        op.preVerificationGas = 81_057; // 70,485 x 1.15
        op.verificationGasLimit = 142_409 + 130_000; // 123,834 x 1.15 + overhead
        op.callGasLimit = 109_515; // 95,231 x 1.15
        uint256 maxFee = 2 * block.basefee + 1_000_000;
        if (maxFee > dep.maxFeePerGas()) maxFee = dep.maxFeePerGas();
        uint256 gas = op.callGasLimit + 3 * op.verificationGasLimit + op.preVerificationGas;
        if (maxFee > dep.maxCostPerOp() / gas) maxFee = dep.maxCostPerOp() / gas;
        op.maxFeePerGas = maxFee;
        op.maxPriorityFeePerGas = 1_000_000;
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));

        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        vm.prank(eoa, eoa);
        EP.handleOps(ops, payable(makeAddr("bundler"))); // reverts (AA33) if the paymaster refuses
        assertEq(v.recoveryModule.requestOf(acct).readyAt, 0, "the veto cancelled the recovery");
    }
}
