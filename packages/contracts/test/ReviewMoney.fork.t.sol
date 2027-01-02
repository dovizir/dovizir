// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {IouToken} from "../src/IouToken.sol";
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

interface ICbsw {
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
}

contract Witness {
    uint256 public hits;
    function poke() external { hits++; }
}

/// FORK_BLOCK=<tip-50> FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-path 'test/*.fork.t.sol'
/// Regressions for the 2026-12-05 adversarial review (money lens), against
/// the real EntryPoint v0.6 + Coinbase factory with DeployV1 parameters.
contract ReviewMoneyForkTest is Test {
    IEP constant EP = IEP(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    IFactory constant FACTORY = IFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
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
        string memory rpc = vm.envOr("FORK_RPC", vm.envOr("FORK_RPC_BASE", string("")));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc); else vm.createSelectFork(rpc, b);
        forked = true;
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt)); // real deploy params
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0); // amounts here are exact (CostTreasury.fork.t.sol tests the charge)
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.deal(maintainer, 200 ether); // sized for Celo (fees in CELO at ~1000 gwei caps)
        vm.startPrank(maintainer);
        v.paymaster.deposit{value: 100 ether}();
        v.paymaster.addStake{value: 0.1 ether}(1 days);
        vm.stopPrank();
        // certify a sarraf (open certification: deposit + 7-day TWAB)
        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
        assertTrue(v.sarrafRegistry.isCertified(sarraf));
        vm.deal(address(this), 100 ether);
        v.paymaster.depositFor{value: 100 ether}(sarraf); // the sarraf pays its members' gas
    }

    function _signedOp(address acct, uint256 pk, uint256 nonce, bytes memory callData, uint256 pvg)
        internal
        view
        returns (UserOperation memory op)
    {
        op.sender = acct;
        op.nonce = nonce;
        op.callData = callData;
        op.callGasLimit = 60_000;
        op.verificationGasLimit = 150_000;
        op.preVerificationGas = pvg;
        op.maxFeePerGas = dep.maxFeePerGas(); // at the paymaster's caps
        op.maxPriorityFeePerGas = dep.maxPriorityFeePerGas();
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    /// P1 (fixed): one member calling handleOps directly can no longer (a)
    /// pack unbounded ops into one bundle — validation reserves each slot —
    /// nor (b) inflate gas/fees past the caps. Known bound: on an idle
    /// account the stored budget day is stale, so the first bundle may use
    /// today's AND the "tomorrow" budget (2q); past that it is refused.
    function test_fork_P1_quotaHoldsInsideOneBundle() public {
        if (!forked) { vm.skip(true); return; }
        (address ownerEoa, uint256 ownerPk, address acct) = _member("member-device");
        uint256 q = dep.opsPerDay();
        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(v.iou), 0, abi.encodeCall(IouToken.setApprovalForAll, (address(v.pool), true))
        );
        UserOperation[] memory ops = new UserOperation[](2 * q + 1);
        for (uint256 i; i < 2 * q + 1; ++i) ops[i] = _signedOp(acct, ownerPk, i, cd, 100_000);
        vm.prank(ownerEoa, ownerEoa);
        vm.expectRevert(); // FailedOp(2q, "AA33 ... Paymaster: daily quota")
        EP.handleOps(ops, payable(makeAddr("attacker-beneficiary")));

        // 2q go through, costing at most 2q * capped fees
        UserOperation[] memory ok = new UserOperation[](2 * q);
        for (uint256 i; i < 2 * q; ++i) ok[i] = ops[i];
        uint256 depBefore = EP.balanceOf(address(v.paymaster));
        vm.prank(ownerEoa, ownerEoa);
        EP.handleOps(ok, payable(makeAddr("attacker-beneficiary")));
        uint256 spent = depBefore - EP.balanceOf(address(v.paymaster));
        assertLe(spent, 2 * q * (100_000 + 150_000 * 3 + 60_000) * dep.maxFeePerGas(), "bounded by caps");

        // the day has now rolled: a further bundle the same day is "not due"
        UserOperation[] memory more = new UserOperation[](1);
        more[0] = _signedOp(acct, ownerPk, 2 * q, cd, 100_000);
        vm.prank(ownerEoa, ownerEoa);
        vm.expectRevert(); // AA32 paymaster expired or not due (validAfter = next midnight)
        EP.handleOps(more, payable(makeAddr("attacker-beneficiary")));
    }

    function test_fork_P1_inflatedPreVerificationGas_refused() public {
        if (!forked) { vm.skip(true); return; }
        (address ownerEoa, uint256 ownerPk, address acct) = _member("member-device-pvg");
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = _signedOp(acct, ownerPk, 0, abi.encodeWithSelector(EXECUTE, address(v.iou), 0,
            abi.encodeCall(IouToken.setApprovalForAll, (address(v.pool), true))), 1_450_000);
        vm.prank(ownerEoa, ownerEoa);
        vm.expectRevert(); // AA33 Paymaster: gas over cap
        EP.handleOps(ops, payable(makeAddr("attacker-beneficiary")));
    }

    function _member(string memory name) internal returns (address eoa, uint256 pk, address acct) {
        (eoa, pk) = makeAddrAndKey(name);
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(eoa);
        acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
    }

    /// P2 (fixed): a self-call may only manage owners; the nested
    /// execute(self, 0, execute(ANY, ...)) bypass is refused.
    function test_fork_P2_selfCallToArbitraryTarget_refused() public {
        if (!forked) { vm.skip(true); return; }
        (address ownerEoa, uint256 ownerPk) = makeAddrAndKey("member-device-2");
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(ownerEoa);
        address acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        Witness w = new Witness(); // stands in for any non-protocol contract (DEX, spam, gas burner)
        bytes memory inner = abi.encodeWithSelector(EXECUTE, address(w), 0, abi.encodeCall(Witness.poke, ()));
        bytes memory cd = abi.encodeWithSelector(EXECUTE, acct, 0, inner);
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = _signedOp(acct, ownerPk, 0, cd, 60_000);
        vm.expectRevert(); // AA33 Paymaster: target not allowed
        EP.handleOps(ops, payable(makeAddr("bundler")));
        assertEq(w.hits(), 0);
    }

    /// R1 (fixed): a sarraf that initiates a recovery and then removes the
    /// member can no longer block the veto — cancel(self) is always sponsored
    /// while a request is pending, so the takeover never executes.
    function test_fork_R1_vetoSurvivesRemovalFromMembership() public {
        if (!forked) { vm.skip(true); return; }
        bytes32 vx = keccak256("victim-x");
        bytes32 vy = keccak256("victim-y");
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(vx, vy); // the member's phone passkey
        owners[1] = abi.encode(address(v.recoveryModule)); // module as address owner (as designed)
        address acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);

        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        bytes32 ax = keccak256("sarraf-x");
        bytes32 ay = keccak256("sarraf-y");
        vm.startPrank(sarraf);
        v.recoveryModule.initiate(acct, ax, ay);
        v.memberRegistry.removeMember(acct);
        vm.stopPrank();

        // The member's sponsored cancel is accepted by the paymaster...
        UserOperation memory op;
        op.sender = acct;
        op.verificationGasLimit = 150_000;
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        op.callData = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        vm.prank(address(EP));
        (, uint256 vd) = v.paymaster.validatePaymasterUserOp(op, bytes32(0), 0.001 ether);
        assertEq(vd >> 208, 0, "veto sponsored");
        // ...and once it lands (the account itself calls cancel), there is nothing to execute.
        vm.prank(acct);
        v.recoveryModule.cancel(acct);
        vm.warp(vm.getBlockTimestamp() + 72 hours);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.expectRevert();
        v.recoveryModule.execute(acct);
        assertTrue(ICbsw(acct).isOwnerPublicKey(vx, vy), "member's phone still an owner");
        assertFalse(ICbsw(acct).isOwnerPublicKey(ax, ay), "sarraf key never installed");
    }
}
