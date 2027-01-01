// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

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
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        // These tests' actors are plain keys, which can never register recovery
        // words: say they all have them. The limit itself is checked below.
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function test_noWordsLimit_isWired() public {
        vm.clearMockedCalls();
        assertEq(address(v.iou.holdingGate()), address(v.recoveryModule));
        assertEq(v.iou.NO_WORDS_LIMIT(), 1_000e6);
        address sarraf = makeAddr("wordless");
        usdt.mint(sarraf, 1_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1_000e6);
        vm.expectRevert(bytes("IouToken: recovery words needed"));
        v.pool.deposit(1_000e6);
        v.pool.deposit(1_000e6 - 1);
        vm.stopPrank();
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
        assertEq(v.guard.defaultWalletCap(), type(uint256).max, "no wallet cap");
        assertEq(v.guard.defaultSarrafCap(), type(uint256).max, "no sarraf cap");
    }

    function test_paymasterOwnerAndTargets() public view {
        assertEq(v.paymaster.owner(), maintainer, "paymaster owner");
        assertTrue(v.paymaster.isTarget(address(v.iou)), "iou target");
        assertTrue(v.paymaster.isTarget(address(v.pool)), "pool target");
        assertTrue(v.paymaster.isTarget(address(v.memberRegistry)), "member target");
        assertTrue(v.paymaster.isTarget(address(v.sarrafRegistry)), "sarraf target");
        assertTrue(v.paymaster.isTarget(address(v.kycRegistry)), "kyc target");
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
        Business.evaluate(v.sarrafRegistry);
        assertTrue(v.sarrafRegistry.isCertified(sarraf), "sarraf certified");

        // Sponsor a member and issue to them.
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(sarraf);
        v.pool.issue(member, 2_000e6);
        assertEq(v.iou.balanceOf(member, v.pool.trancheId(sarraf)), 2_000e6, "member holds 2000");

        // Redeem 1000 USDT: 0.2% fee, member gets 998.
        vm.prank(member);
        v.pool.redeem(sarraf, 1_000e6);
        assertEq(usdt.balanceOf(member), 998e6, "member receives 998");
        assertEq(v.costs.totalRedeemFees(), 2e6, "the treasury receives the 2 fee");
    }

    // ------------------------------------------------- no wallet cap at launch

    function _back(address sarraf, uint256 amount) internal {
        usdt.mint(sarraf, amount);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certifiedSarraf() internal returns (address sarraf) {
        sarraf = makeAddr("sarraf");
        _back(sarraf, 200_000e6);
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
    }

    /// A member and a shop both receive far above the old $2,000, by issue and
    /// by transfer.
    function test_walletAndShop_receiveWellAbove2000() public {
        address sarraf = _certifiedSarraf();
        address member = makeAddr("member");
        address shop = makeAddr("shop");
        uint256 id = v.pool.trancheId(sarraf);

        vm.startPrank(sarraf);
        v.memberRegistry.addMember(member);
        v.memberRegistry.addMember(shop);
        v.pool.issue(member, 100_000e6);
        vm.stopPrank();

        vm.prank(member);
        v.iou.safeTransferFrom(member, shop, id, 60_000e6, "");
        assertEq(v.iou.balanceOf(member, id), 40_000e6, "member");
        assertEq(v.iou.balanceOf(shop, id), 60_000e6, "shop");
    }

    /// The mechanism stays: a cap set later (default or per wallet) limits
    /// inflow only. Sending and redeeming from above the cap still work.
    function test_walletCapSetLater_limitsInflowOnly() public {
        address sarraf = _certifiedSarraf();
        address member = makeAddr("member");
        address shop = makeAddr("shop");
        uint256 id = v.pool.trancheId(sarraf);

        vm.startPrank(sarraf);
        v.memberRegistry.addMember(member);
        v.memberRegistry.addMember(shop);
        v.pool.issue(member, 10_000e6);
        vm.stopPrank();

        vm.prank(maintainer);
        v.guard.setDefaultWalletCap(500e6);
        vm.prank(sarraf);
        vm.expectRevert(bytes("Guard: wallet cap"));
        v.pool.issue(member, 1);

        // member holds far more than the cap: sending and redeeming still work
        vm.startPrank(member);
        v.iou.safeTransferFrom(member, shop, id, 500e6, "");
        v.pool.redeem(sarraf, 1_000e6);
        vm.expectRevert(bytes("Guard: wallet cap"));
        v.iou.safeTransferFrom(member, shop, id, 1, "");
        vm.stopPrank();

        // A per-wallet override lifts one wallet; 0 goes back to the default.
        vm.prank(maintainer);
        v.guard.setWalletCap(shop, type(uint256).max);
        vm.prank(member);
        v.iou.safeTransferFrom(member, shop, id, 5_000e6, "");
        vm.prank(maintainer);
        v.guard.setWalletCap(shop, 0);
        assertEq(v.guard.walletCapOf(shop), 500e6, "back to default");
        vm.prank(shop);
        v.pool.redeem(sarraf, 5_500e6);
    }

    // ------------------------------------------------- no sarraf cap at launch

    /// Far above the old $100k, when backed: issue, then receive a migration
    /// from a decertified sarraf. Only the backing bounds issuance.
    function test_sarraf_issuesAndReceivesMigrationFarAbove100k() public {
        address a = makeAddr("sarrafA");
        address b = makeAddr("sarrafB");
        address member = makeAddr("member");
        _back(a, 500_000e6);
        _back(b, 2_000_000e6);
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(a);
        Business.evaluate(v.sarrafRegistry);
        vm.prank(b);
        Business.evaluate(v.sarrafRegistry);

        vm.startPrank(a);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 4_000e6);
        v.pool.redeem(a, 496_000e6); // the rest, cashed out
        vm.stopPrank();

        // a's 4k is below 90% of the 5k floor: decertify it.
        uint256 t = vm.getBlockTimestamp() + 7 days;
        for (uint256 i; i < 3; ++i) {
            vm.warp(t + i * 1 days);
            vm.prank(maintainer);
            v.sarrafRegistry.evaluateFor(a);
        }
        assertFalse(v.sarrafRegistry.isCertified(a), "a decertified");

        vm.prank(b);
        v.sarrafRegistry.setAccepting(true);
        vm.prank(member);
        v.pool.migrate(a, b, 4_000e6);
        assertEq(v.pool.outstandingOf(b), 2_004_000e6, "b received the migration");

        vm.startPrank(b);
        v.memberRegistry.addMember(member); // moving joins nothing: b approves
        v.pool.issue(member, 2_000_000e6); // all b holds
        vm.stopPrank();
        assertEq(v.pool.outstandingOf(b), 2_004_000e6);
        assertEq(v.iou.balanceOf(member, v.pool.trancheId(b)), 2_004_000e6);
    }

    /// A sarraf cap set later stops depositing above it, never handing out or
    /// redeeming.
    function test_sarrafCapSetLater_blocksDepositNotRedeem() public {
        address sarraf = _certifiedSarraf();
        address member = makeAddr("member");
        vm.startPrank(sarraf);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 150_000e6);
        vm.stopPrank();

        vm.prank(maintainer);
        v.guard.setDefaultSarrafCap(10_000e6);
        usdt.mint(sarraf, 1_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1_000e6);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        v.pool.deposit(1_000e6);
        v.pool.issue(member, 1_000e6); // from what it holds
        vm.stopPrank();
        vm.prank(member);
        v.pool.redeem(sarraf, 151_000e6);

        vm.prank(maintainer);
        v.guard.setSarrafCap(sarraf, type(uint256).max);
        vm.prank(sarraf);
        v.pool.deposit(1_000e6);
        vm.prank(maintainer);
        v.guard.setSarrafCap(sarraf, 0);
        assertEq(v.guard.sarrafCapOf(sarraf), 10_000e6, "back to default");
        assertEq(v.pool.outstandingOf(sarraf), 50_000e6);
    }

    // ------------------------------------------------------------ toman escrow

    function test_tomanEscrow_wired() public view {
        assertTrue(v.paymaster.isTarget(address(v.sealedPay)), "sealed pay target");
        assertTrue(v.iou.holdingExempt(address(v.sealedPay)), "sealed pay holds for others");
        assertEq(v.stepRouter.sealedPay(), address(v.sealedPay), "router -> sealed pay");
        assertEq(v.sealedPay.maintainer(), maintainer, "sealed pay maintainer");
        assertTrue(v.paymaster.isTarget(address(v.tomanEscrow)), "toman target");
        assertTrue(v.paymaster.isTarget(address(v.shopEscrow)), "shop target");
        assertTrue(v.iou.holdingExempt(address(v.tomanEscrow)), "toman holds others' hawala");
        assertTrue(v.iou.holdingExempt(address(v.shopEscrow)), "shop holds others' hawala");
        assertEq(v.paymaster.shopEscrow(), address(v.stepRouter), "the paymaster asks the router");
        assertEq(v.shopEscrow.paymaster(), address(v.stepRouter), "shop answers the router");
        assertEq(v.stepRouter.paymaster(), address(v.paymaster), "router answers the paymaster");
        assertEq(v.stepRouter.shopEscrow(), address(v.shopEscrow));
        assertEq(v.stepRouter.tomanEscrow(), address(v.tomanEscrow));
        assertEq(v.pool.handOutEscrow(), address(v.tomanEscrow), "own hawala may go to the toman escrow");
        assertEq(address(v.tomanEscrow.iou()), address(v.iou));
        assertEq(address(v.tomanEscrow.members()), address(v.memberRegistry));
        assertEq(address(v.tomanEscrow.sarrafs()), address(v.sarrafRegistry));
    }

    /// Flow 4 on the deployed system: a sarraf's own hawala to its member,
    /// above the old limits, confirmed by the sarraf's own account.
    function test_tomanEscrow_purchase_ownHawala() public {
        address sarraf = _certifiedSarraf();
        address member = makeAddr("member");
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        uint256 id = v.pool.trancheId(sarraf);
        TomanEscrow.Leg[] memory l = new TomanEscrow.Leg[](1);
        l[0] = TomanEscrow.Leg(50_000e6, sarraf, address(0));
        vm.prank(sarraf);
        v.iou.safeTransferFrom(sarraf, address(v.tomanEscrow), id, 50_000e6, abi.encode(uint8(2), member, uint256(1 days), l));
        uint256 deal = v.tomanEscrow.dealCount();
        vm.prank(member);
        v.tomanEscrow.markSent(deal, 0, keccak256("receipt"), keccak256("code"));
        vm.prank(sarraf);
        v.tomanEscrow.confirm(deal, 0);
        assertEq(v.iou.balanceOf(member, id), 50_000e6);
        // A stranger is not its member: refused.
        l[0].amount = 1e6;
        vm.prank(sarraf);
        vm.expectRevert("Toman: not your member");
        v.iou.safeTransferFrom(sarraf, address(v.tomanEscrow), id, 1e6, abi.encode(uint8(2), makeAddr("x"), uint256(0), l));
    }
}
