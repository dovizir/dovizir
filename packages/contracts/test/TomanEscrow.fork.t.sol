// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {IouToken} from "../src/IouToken.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

interface ITomanEP {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
}

interface ITomanFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

interface ICbswHash {
    function replaySafeHash(bytes32 hash) external view returns (bytes32);
}

/// FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-path 'test/TomanEscrow.fork.t.sol'
/// The toman escrow on the real EntryPoint v0.6 and Coinbase Smart Wallets,
/// with the DeployV1 wiring: a sponsored sale, a removed customer's sponsored
/// dispute through the StepRouter, and a split signed by two smart wallets.
contract TomanEscrowForkTest is Test {
    ITomanEP constant EP = ITomanEP(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    ITomanFactory constant FACTORY = ITomanFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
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
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.deal(maintainer, 200 ether);
        vm.startPrank(maintainer);
        v.paymaster.deposit{value: 100 ether}();
        v.paymaster.addStake{value: 0.1 ether}(1 days);
        vm.stopPrank();
        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
        vm.deal(address(this), 100 ether);
        v.paymaster.depositFor{value: 100 ether}(sarraf);
    }

    function _account(string memory name) internal returns (uint256 pk, address acct) {
        address eoa;
        (eoa, pk) = makeAddrAndKey(name);
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(eoa);
        acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
    }

    function _op(address acct, uint256 pk, uint256 nonce, address target, bytes memory data, uint256 callGas)
        internal
        view
        returns (UserOperation[] memory ops)
    {
        UserOperation memory op;
        op.sender = acct;
        op.nonce = nonce;
        op.callData = abi.encodeWithSelector(EXECUTE, target, 0, data);
        op.callGasLimit = callGas;
        op.verificationGasLimit = 300_000;
        op.preVerificationGas = 60_000;
        op.maxFeePerGas = dep.maxFeePerGas();
        op.maxPriorityFeePerGas = dep.maxPriorityFeePerGas();
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
        ops = new UserOperation[](1);
        ops[0] = op;
    }

    function _walletSig(uint256 pk, address acct, bytes32 digest) internal view returns (bytes memory) {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, ICbswHash(acct).replaySafeHash(digest));
        return abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    function test_fork_toman_sponsoredSale_removedCustomerDisputes_walletsSignSplit() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (uint256 custPk, address cust) = _account("toman-customer");
        (uint256 repPk, address rep) = _account("toman-rep");
        uint256 tid = v.pool.trancheId(sarraf);
        vm.prank(sarraf);
        v.pool.issue(cust, 500e6);

        // 1. The customer's sale, sponsored by its sarraf: one hawala transfer.
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(200e6, rep, sarraf);
        bytes memory pay = abi.encodeCall(
            IouToken.safeTransferFrom,
            (cust, address(v.tomanEscrow), tid, 200e6, abi.encode(uint8(1), sarraf, uint256(0), l))
        );
        EP.handleOps(_op(cust, custPk, 0, address(v.iou), pay, 400_000), payable(makeAddr("bundler")));
        uint256 id = v.tomanEscrow.dealCount();
        assertEq(id, 1, "deal opened");
        assertEq(v.iou.balanceOf(address(v.tomanEscrow), tid), 200e6);

        // 2. The representative marks it sent (an ordinary sponsored step).
        bytes memory sent = abi.encodeCall(TomanEscrow.markSent, (id, 0, keccak256("img"), keccak256("code")));
        EP.handleOps(_op(rep, repPk, 0, address(v.tomanEscrow), sent, 200_000), payable(makeAddr("bundler")));
        assertEq(uint256(v.tomanEscrow.partOf(id, 0).state), uint256(TomanEscrow.State.Sent));

        // 3. The sarraf removes the customer; its dispute is still sponsored.
        vm.prank(sarraf);
        v.memberRegistry.removeMember(cust);
        bytes memory disp = abi.encodeCall(TomanEscrow.dispute, (id, 0, uint8(1), keccak256("statement")));
        EP.handleOps(_op(cust, custPk, 1, address(v.tomanEscrow), disp, 300_000), payable(makeAddr("bundler")));
        assertEq(uint256(v.tomanEscrow.partOf(id, 0).state), uint256(TomanEscrow.State.Disputed));
        // Two blocks on, the customer draws the judges, also sponsored.
        vm.roll(block.number + 2);
        // A fork has no hashes for blocks made in the test: give the committed one.
        vm.setBlockhash(v.tomanEscrow.partOf(id, 0).drawBlock, keccak256("committed block"));
        bytes memory draw = abi.encodeCall(TomanEscrow.drawJudges, (id, 0));
        EP.handleOps(_op(cust, custPk, 2, address(v.tomanEscrow), draw, 300_000), payable(makeAddr("bundler")));
        // No other certified sarraf to judge: "both must agree".
        assertEq(uint256(v.tomanEscrow.partOf(id, 0).state), uint256(TomanEscrow.State.Undecided));

        // 4. Both smart wallets sign the same split (ERC-1271); anyone submits.
        bytes32 digest = v.tomanEscrow.splitDigest(id, 0, 120e6);
        bytes memory repSig = _walletSig(repPk, rep, digest);
        bytes memory custSig = _walletSig(custPk, cust, digest);
        vm.expectRevert("Toman: not signed by both");
        v.tomanEscrow.splitBySignatures(id, 0, 120e6, custSig, repSig);
        v.tomanEscrow.splitBySignatures(id, 0, 120e6, repSig, custSig);
        assertEq(v.iou.balanceOf(sarraf, tid) , 100_000e6 - 500e6 + 120e6, "the sarraf's split");
        assertEq(v.iou.balanceOf(cust, tid), 300e6 + 80e6, "the customer's split");
        assertEq(v.iou.balanceOf(address(v.tomanEscrow), tid), 0);
    }

    /// A smart wallet whose own step nobody pays for signs "not received" and
    /// anyone sends it; without an answer 3 days release the hawala.
    function test_fork_toman_silence_andTheSignedAnswer() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (uint256 custPk, address cust) = _account("toman-customer");
        (, address rep) = _account("toman-rep");
        uint256 tid = v.pool.trancheId(sarraf);
        vm.prank(sarraf);
        v.pool.issue(cust, 500e6);
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(200e6, rep, sarraf);
        for (uint256 id = 1; id <= 2; ++id) {
            vm.prank(cust);
            v.iou.safeTransferFrom(cust, address(v.tomanEscrow), tid, 200e6, abi.encode(uint8(1), sarraf, uint256(0), l));
            vm.prank(rep);
            v.tomanEscrow.markSent(id, 0, keccak256(abi.encode("img", id)), keccak256(abi.encode("code", id)));
        }
        bytes memory sig = _walletSig(custPk, cust, v.tomanEscrow.notReceivedDigest(1, 0, 1));
        vm.expectRevert("Toman: not signed");
        v.tomanEscrow.disputeBySignature(2, 0, 1, sig);
        v.tomanEscrow.disputeBySignature(1, 0, 1, sig);
        assertEq(uint256(v.tomanEscrow.partOf(1, 0).state), uint256(TomanEscrow.State.Disputed));
        vm.warp(vm.getBlockTimestamp() + 3 days);
        uint256 before = v.iou.balanceOf(sarraf, tid);
        v.tomanEscrow.settle(2, 0);
        assertEq(v.iou.balanceOf(sarraf, tid), before + 200e6);
    }

    /// On the real EntryPoint: accounts that are nobody's member take nothing
    /// from the deal's sarraf's tank; a customer of another certified sarraf
    /// whose tank is empty is sponsored, with the gas the app gives a step.
    function test_fork_toman_visitors() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        address other = makeAddr("other sarraf");
        usdt.mint(other, 100_000e6);
        vm.startPrank(other);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        Business.evaluate(v.sarrafRegistry);
        vm.stopPrank();
        (, address rep) = _account("toman-rep");
        (, address x) = _account("toman-member");
        uint256 tid = v.pool.trancheId(sarraf);
        vm.startPrank(sarraf);
        v.pool.issue(x, 1e6);
        v.memberRegistry.removeMember(x);
        vm.stopPrank();
        // A fresh account: never the paying sarraf's member.
        (address eoa, uint256 pk2) = makeAddrAndKey("toman-stranger");
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(eoa);
        address y = FACTORY.createAccount(owners, 0);
        vm.prank(x);
        v.iou.safeTransferFrom(x, y, tid, 2, "");
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](2);
        (l[0], l[1]) = (TomanEscrow.Leg(1, rep, sarraf), TomanEscrow.Leg(1, rep, sarraf));
        vm.prank(y);
        v.iou.safeTransferFrom(y, address(v.tomanEscrow), tid, 2, abi.encode(uint8(1), sarraf, uint256(0), l));
        vm.startPrank(rep);
        v.tomanEscrow.markSent(1, 0, 0, 0);
        v.tomanEscrow.markSent(1, 1, 0, 0);
        vm.stopPrank();

        bytes memory disp = abi.encodeCall(TomanEscrow.dispute, (1, 0, uint8(1), bytes32(0)));
        UserOperation[] memory ops = _op(y, pk2, 0, address(v.tomanEscrow), disp, 250_000);
        uint256 tank = v.paymaster.tankOf(sarraf);
        vm.expectRevert(abi.encodeWithSignature("FailedOp(uint256,string)", 0, "AA33 reverted: Paymaster: not a member"));
        EP.handleOps(ops, payable(makeAddr("bundler")));
        assertEq(v.paymaster.tankOf(sarraf), tank, "nothing for a stranger");

        vm.prank(other);
        v.memberRegistry.addMember(y);
        EP.handleOps(ops, payable(makeAddr("bundler")));
        assertEq(uint256(v.tomanEscrow.partOf(1, 0).state), uint256(TomanEscrow.State.Disputed));
        assertLt(v.paymaster.tankOf(sarraf), tank, "the deal's sarraf paid");
        assertEq(v.stepRouter.visitorStepsOn(sarraf, other, vm.getBlockTimestamp() / 1 days), 1);
    }
}
