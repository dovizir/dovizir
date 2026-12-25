// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

contract DeployV1Test is Test {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    DeployV1 internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer;

    function setUp() public {
        usdt = new MockUsdt();
        maintainer = makeAddr("maintainer");
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
    }

    // ------------------------------------------------------------- wiring

    function test_guardWiring() public view {
        assertEq(address(v.iou.guard()), address(v.guard), "iou guard");
        assertEq(address(v.pool.guard()), address(v.guard), "pool guard");
        assertEq(v.iou.reservePool(), address(v.pool), "iou reservePool");
        assertEq(v.memberRegistry.recovery(), address(v.recoveryModule), "member registry -> recovery (leave hook)");
    }

    function test_guardParams() public view {
        assertEq(v.guard.maintainer(), maintainer, "guard maintainer");
        assertEq(v.guard.defaultWalletCap(), 2_000e6, "wallet cap");
        assertEq(v.guard.defaultSarrafCap(), 100_000e6, "sarraf cap");
    }

    function test_paymasterOwnerAndTargets() public view {
        assertEq(v.paymaster.owner(), maintainer, "paymaster owner");
        assertTrue(v.paymaster.isTarget(address(v.iou)), "iou target");
        assertTrue(v.paymaster.isTarget(address(v.pool)), "pool target");
        assertTrue(v.paymaster.isTarget(address(v.memberRegistry)), "member target");
        assertTrue(v.paymaster.isTarget(address(v.sarrafRegistry)), "sarraf target");
        assertTrue(v.paymaster.isTarget(address(v.kycRegistry)), "kyc target");
        assertTrue(v.paymaster.isTarget(address(v.handleRegistry)), "handle target");
        assertTrue(v.paymaster.isTarget(address(v.recoveryModule)), "recovery target");
        assertFalse(v.paymaster.isTarget(address(usdt)), "usdt is not a target");
    }

    function test_noteVaultSlotIsDead() public view {
        assertEq(v.iou.noteVault(), DEAD, "iou noteVault");
    }

    // ------------------------------------------------------- money path

    function test_smokeMoneyPath() public {
        address sarraf = makeAddr("sarraf");
        address member = makeAddr("member");

        // Sarraf backs the pool with $1M.
        usdt.mint(sarraf, 1_000_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1_000_000e6);
        v.pool.deposit(1_000_000e6);
        vm.stopPrank();

        // One full TWAB window later, the sarraf certifies.
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        assertTrue(v.sarrafRegistry.isCertified(sarraf), "sarraf certified");

        // Sponsor a member and issue up to the wallet cap.
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(sarraf);
        v.pool.issue(member, 2_000e6);
        assertEq(v.iou.balanceOf(member, v.pool.trancheId(sarraf)), 2_000e6, "member holds 2000");

        // One unit over the wallet cap is refused.
        vm.prank(sarraf);
        vm.expectRevert(bytes("Guard: wallet cap"));
        v.pool.issue(member, 1);

        // Redeem 1000 USDT: 0.9% fee, member gets 991.
        vm.prank(member);
        v.pool.redeem(sarraf, 1_000e6);
        assertEq(usdt.balanceOf(member), 991e6, "member receives 991");
        assertEq(usdt.balanceOf(address(v.fund)), 9e6, "fund receives 9 fee");
    }
}
