// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Test harness: lets a test set the deploy parameters run() would read from env.
contract DeployV1Harness is DeployV1 {
    function setTwabWindow(uint256 w) external {
        twabWindow = w;
    }

    function checkProductionParams(address usdt) external view {
        _requireProductionParams(usdt);
    }
}

/// Regressions for the 2026-12-25 pre-mainnet audit (money lens), on the exact
/// DeployV1 stack. Findings are prefixed A1, A2, ...; "DECISION" tests pin
/// current behaviour that needs a maintainer decision (they pass today and
/// document the gap rather than fix it).
contract AuditMoney2026Test is Test {
    DeployV1 internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal member = makeAddr("member");
    address internal attacker = makeAddr("attacker");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function _deposit(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who, uint256 amount) internal {
        _deposit(who, amount);
        vm.warp(block.timestamp + 7 days);
        vm.prank(who);
        v.sarrafRegistry.evaluate();
        assertTrue(v.sarrafRegistry.isCertified(who), "certify");
    }

    // ------------------------------------------------------------------ A1

    /// A1 (HIGH, fixed): right after deploy totalDeposits == 0, so floor() == 0
    /// and `twab (0) >= floor (0)` certified ANY caller with zero backing.
    /// Certification is sticky (only the sarraf's own evaluate() can drop it),
    /// so a mempool watcher could certify unlimited Sybil addresses for free,
    /// forever: each one is then exempt from any wallet cap, draws 1,500
    /// sponsored ops/day from the maintainer's paymaster deposit, can sponsor
    /// members, attest KYC tiers, and shows as a certified desk.
    function test_A1_zeroBacking_cannotCertify_onFreshDeploy() public {
        assertEq(v.sarrafRegistry.floor(), 0, "floor is 0 before any deposit");
        vm.prank(attacker);
        v.sarrafRegistry.evaluate();
        assertFalse(v.sarrafRegistry.isCertified(attacker), "zero-backing address certified");
    }

    /// The wallet-cap exemption is the concrete money impact of A1: a wallet
    /// "certified" for free would dodge a wallet cap the maintainer has set. After
    /// the fix the cap holds.
    function test_A1_walletCapExemption_notFreeAfterFix() public {
        address m = v.guard.maintainer();
        vm.prank(m);
        v.guard.setDefaultWalletCap(2_000e6); // unlimited at deploy
        vm.prank(attacker);
        v.sarrafRegistry.evaluate();
        _certify(sarraf, 100_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(sarraf);
        vm.prank(sarraf);
        v.pool.issue(sarraf, 10_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(attacker); // hand-outs go to members only
        vm.prank(sarraf);
        vm.expectRevert("Guard: wallet cap");
        v.iou.safeTransferFrom(sarraf, attacker, uint256(uint160(sarraf)), 10_000e6, "");
    }

    /// The legitimate bootstrap still works: the first depositor certifies after
    /// the 7-day window, and a dust depositor alongside it does not.
    function test_A1_bootstrap_firstRealSarraf_stillCertifies() public {
        _deposit(attacker, 1); // 1 micro-USDT
        _certify(sarraf, 10_000e6);
        vm.prank(attacker);
        v.sarrafRegistry.evaluate();
        assertFalse(v.sarrafRegistry.isCertified(attacker), "dust depositor");
    }

    // ------------------------------------------------------------------ A2

    /// A2 (MEDIUM, fixed): TWAB_WINDOW is immutable and run() reads it from env;
    /// ops/qa/env.sh exports TWAB_WINDOW=900, and deploy-mainnet.sh passes the
    /// shell env through, so a mainnet deploy from a shell that once sourced the
    /// qa env would certify sarrafs on a 15-minute average (and
    /// verify-deployment.mjs did not check it). run() now refuses it.
    function test_A2_mainnetDeploy_refusesShortTwabWindow() public {
        DeployV1Harness h = new DeployV1Harness();
        h.setTwabWindow(900);
        vm.chainId(42220);
        vm.expectRevert("DeployV1: TWAB_WINDOW must be the 7-day default on mainnet");
        h.checkProductionParams(0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e);
    }

    function test_A2_mainnetDeploy_refusesNonTetherUsdt() public {
        DeployV1Harness h = new DeployV1Harness();
        vm.chainId(42220);
        vm.expectRevert("DeployV1: USDT must be Tether's USDT on Celo");
        h.checkProductionParams(address(usdt));
    }

    function test_A2_mainnetDeploy_defaultsPass_andTestnetMayShorten() public {
        DeployV1Harness h = new DeployV1Harness();
        vm.chainId(42220);
        h.checkProductionParams(0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e);
        h.setTwabWindow(900);
        vm.chainId(11142220); // Celo Sepolia (qa) keeps its short window
        h.checkProductionParams(address(usdt));
    }

    // ------------------------------------------- DECISION (documented, unfixed)

    /// D-A, superseded: there is no excess backing. A depositor that never
    /// certifies holds its own hawala and redeems it, at the usual 0.9%, once
    /// its 24h wait is over.
    function test_DA_nonCertifiedDepositor_redeemsItsOwnHawala() public {
        _deposit(sarraf, 50_000e6);
        _deposit(makeAddr("whale"), 1_000_000e6); // floor jumps to $210k
        vm.warp(block.timestamp + 7 days);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        assertFalse(v.sarrafRegistry.isCertified(sarraf));
        assertEq(v.iou.balanceOf(sarraf, uint256(uint160(sarraf))), 50_000e6);

        uint256 fundBefore = v.fund.totalReserves();
        vm.prank(sarraf);
        v.pool.redeem(sarraf, 50_000e6);
        assertEq(usdt.balanceOf(sarraf), 50_000e6 - 450e6, "net of 0.9%");
        assertEq(v.fund.totalReserves() - fundBefore, 450e6, "fee booked in the fund");
        assertEq(usdt.balanceOf(address(v.fund)), 450e6, "fee held by the fund");
        assertEq(v.pool.backingOf(sarraf), 0);
        assertEq(v.pool.totalDeposits(), 1_000_000e6, "floor input drops too");
    }

    /// D-B (decided: option 1, evaluateFor). Formerly
    /// test_DECISION_certification_isSticky_withZeroBacking: a sarraf whose
    /// backing is fully redeemed no longer stays certified just by never
    /// evaluating itself — the maintainer can run the (decertify-only) evaluation.
    function test_DB_zeroBackingSarraf_isDecertifiedByMaintainer() public {
        _certify(sarraf, 10_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(sarraf);
        v.pool.issue(member, 2_000e6);
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
        _deposit(makeAddr("other"), 1_000_000e6); // floor now $202k
        vm.warp(block.timestamp + 30 days);
        assertLt(v.sarrafRegistry.twabOf(sarraf), v.sarrafRegistry.floor());
        assertTrue(v.sarrafRegistry.isCertified(sarraf), "still certified until evaluated");
        for (uint256 i; i < 3; ++i) {
            vm.prank(maintainer);
            v.sarrafRegistry.evaluateFor(sarraf);
            vm.warp(block.timestamp + 1 days);
        }
        assertFalse(v.sarrafRegistry.isCertified(sarraf), "decertified by the maintainer");
    }

    /// DECISION D-C (fee custody): the maintainer alone can pay out 100% of
    /// the fund, the overseeing half included; the 7-day delay is public but
    /// nobody except the maintainer can cancel.
    function test_DECISION_maintainer_canPayOutOverseeingShareToo() public {
        _certify(sarraf, 100_000e6);
        vm.prank(sarraf);
        v.memberRegistry.addMember(sarraf);
        vm.prank(sarraf);
        v.pool.issue(sarraf, 100_000e6);
        vm.prank(sarraf);
        v.pool.redeem(sarraf, 100_000e6); // 900 USDT fee
        uint256 all = v.fund.totalReserves();
        assertEq(all, 900e6);
        vm.prank(maintainer);
        uint256 id = v.treasury.propose(maintainer, uint96(all), "everything");
        vm.warp(block.timestamp + 7 days);
        v.treasury.execute(id);
        assertEq(usdt.balanceOf(maintainer), 900e6);
        assertEq(v.fund.overseeingShare(), 0, "overseeing half gone too");
    }
}
