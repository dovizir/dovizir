// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Regressions for the 2026-12-05 adversarial review (money lens).
contract ReviewMoneyTest is ArmBase {
    ProtocolGuard guard;
    address maint = makeAddr("maint");
    address memberB1 = makeAddr("memberB1");

    function setUp() public override {
        super.setUp();
        guard = new ProtocolGuard(maint, sarrafRegistry, 2_000e6, type(uint256).max);
        iou.initGuard(address(guard));
        pool.initGuard(address(guard));
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maint);
        guard.lowerIssuanceFee(0);
        _certify(sarrafA);
        _certify(sarrafB);
        _addMember(sarrafA, memberA1);
        _addMember(sarrafB, memberB1);
        vm.prank(sarrafA);
        pool.issue(memberA1, 1_000e6);
        vm.prank(sarrafB);
        pool.issue(memberB1, 1_000e6);
        // Decertify A: a large B deposit lifts the floor to $1M, A evaluates low 3x.
        _deposit(sarrafB, 10_000_000e6);
        for (uint256 i; i < 3; ++i) {
            vm.warp(vm.getBlockTimestamp() + 24 hours);
            vm.prank(sarrafA);
            sarrafRegistry.evaluate();
        }
        assertFalse(sarrafRegistry.isCertified(sarrafA));
        assertTrue(sarrafRegistry.isCertified(sarrafB));
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        uint256 supplyB = pool.outstandingOf(sarrafB);
        vm.prank(maint);
        guard.setSarrafCap(sarrafB, supplyB); // B is now AT its sarraf cap
    }

    /// G1 (fixed): migrate is issuance into toSarraf's tranche — its cap applies.
    function test_G1_migrate_respectsSarrafCap() public {
        uint256 before = pool.outstandingOf(sarrafB);
        vm.prank(memberA1);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        pool.migrate(sarrafA, sarrafB, 1_000e6);
        assertEq(pool.outstandingOf(sarrafB), before);
    }

    /// G2 (KNOWN, LOW, accepted for v1): a cap lowered below a holder's
    /// balance blocks the fee-free migrate (net-zero, but the mint is checked);
    /// redeem and outbound sends still work, so funds are never trapped.
    function test_G2_known_loweredWalletCap_blocksMigrate_butRedeemWorks() public {
        vm.startPrank(maint);
        guard.setSarrafCap(sarrafB, type(uint256).max); // isolate the wallet cap from G1
        guard.setWalletCap(memberA1, 500e6);
        vm.stopPrank();
        vm.prank(memberA1);
        vm.expectRevert(bytes("Guard: wallet cap"));
        pool.migrate(sarrafA, sarrafB, 1_000e6);
        vm.prank(memberA1);
        pool.redeem(sarrafA, 1_000e6); // works, but costs 9 USDT
        assertEq(usdt.balanceOf(memberA1), 991e6);
    }
}

/// D1 (fixed by FeeTreasury): fees are no longer locked — a payout needs a
/// public 7-day proposal by the maintainer, then anyone executes it.
contract DeployV1FundLockTest is ArmBase {
    function test_D1_feesReachableOnlyThroughTheTimelockedTreasury() public {
        MockUsdt u = new MockUsdt();
        DeployV1 dep = new DeployV1();
        DeployV1.V1 memory v = dep.deploy(address(dep), makeAddr("maintainer"), address(u));
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        address s = makeAddr("s");
        address m = makeAddr("m");
        u.mint(s, 100_000e6);
        vm.startPrank(s);
        u.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.startPrank(s);
        v.sarrafRegistry.evaluate();
        v.memberRegistry.addMember(m);
        v.pool.issue(m, 2_000e6);
        vm.stopPrank();
        vm.prank(m);
        v.pool.redeem(s, 2_000e6);
        assertEq(u.balanceOf(address(v.fund)), 18e6, "fee arrived");
        assertEq(v.fund.noteVault(), address(v.treasury), "the treasury is the fund's only payer");

        // no direct path: not the maintainer, not anyone
        vm.prank(v.maintainer);
        vm.expectRevert(bytes("InsuranceFund: only vault"));
        v.fund.payClaim(v.maintainer, 18e6);
        // the deployer cannot re-link the treasury
        vm.prank(address(dep));
        vm.expectRevert(bytes("Treasury: fund already set"));
        v.treasury.setFund(address(this));
        // only the maintainer proposes
        vm.expectRevert(bytes("Treasury: not maintainer"));
        v.treasury.propose(m, 10e6, "x");

        address ops = makeAddr("maintenance-wallet");
        vm.prank(v.maintainer);
        uint256 id = v.treasury.propose(ops, 9e6, "Q1 infrastructure");
        vm.expectRevert(bytes("Treasury: delay not over"));
        v.treasury.execute(id);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        v.treasury.execute(id); // anyone
        assertEq(u.balanceOf(ops), 9e6);
        vm.expectRevert(bytes("Treasury: no payout"));
        v.treasury.execute(id); // once
    }

    function test_D1_maintainerCanCancelDuringTheDelay() public {
        MockUsdt u = new MockUsdt();
        DeployV1 dep = new DeployV1();
        DeployV1.V1 memory v = dep.deploy(address(dep), makeAddr("maintainer"), address(u));
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.startPrank(v.maintainer);
        uint256 id = v.treasury.propose(makeAddr("x"), 1e6, "typo");
        v.treasury.cancel(id);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.expectRevert(bytes("Treasury: no payout"));
        v.treasury.execute(id);
    }
}
