// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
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
        _deposit(sarrafB, 10_000_000e6);
        _decertify(sarrafA);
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

    /// G2 (FIXED): a cap lowered below a holder's balance no longer blocks a
    /// move; a move leaves the holder's total unchanged.
    function test_G2_loweredWalletCap_doesNotBlockMigrate() public {
        vm.startPrank(maint);
        guard.setSarrafCap(sarrafB, type(uint256).max); // isolate the wallet cap from G1
        guard.setWalletCap(memberA1, 500e6);
        vm.stopPrank();
        vm.prank(memberA1);
        pool.migrate(sarrafA, sarrafB, 1_000e6);
        assertEq(pool.outstandingOf(sarrafB) >= 1_000e6, true);
    }
}

/// D1: there is no insurance fund any more. The redeem fee lands in the
/// CostTreasury, which pays the maintainer only through claims the sarrafs see.
contract DeployV1RedeemFeeTest is ArmBase {
    function test_D1_redeemFeeGoesToTheCostTreasury() public {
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
        Business.evaluate(v.sarrafRegistry);
        v.memberRegistry.addMember(m);
        v.pool.issue(m, 2_000e6);
        vm.stopPrank();
        uint256 before = v.costs.funds();
        vm.prank(m);
        v.pool.redeem(s, 2_000e6);
        assertEq(v.pool.redeemFeeSink(), address(v.costs));
        assertEq(v.costs.funds() - before, 4e6, "0.2% to the treasury");
        assertEq(v.costs.totalRedeemFees(), 4e6);
        // only the pool can report a fee, and nobody can take it without a claim
        vm.expectRevert(bytes("Costs: only pool"));
        v.costs.recordFee(1);
        vm.prank(v.maintainer);
        v.costs.payClaims();
        assertEq(u.balanceOf(v.maintainer), 0);
    }
}
