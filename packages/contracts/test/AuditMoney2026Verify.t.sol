// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// Independent verification of audit fix A1 (PR #74). `twab > 0` blocks a
/// zero-backing caller but not a DUST-backed one: the floor then
/// (totalDeposits / 5) rounded to 0 while TVL < 25 micro-USDT, so 1 micro-USDT certifies (sticky).
/// These tests failed against the `twab > 0` fix and pass with MIN_ENTRY_TWAB.
contract AuditMoney2026VerifyTest is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), makeAddr("maintainer"), address(usdt));
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(makeAddr("maintainer"));
        v.guard.lowerIssuanceFee(0);
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function _dep(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _eval(address who) internal {
        vm.prank(who);
        Business.evaluate(v.sarrafRegistry);
    }

    function _sybil(uint256 i) internal pure returns (address) {
        return address(uint160(0x5000 + i));
    }

    /// A quiet first week after deploy: five 1-micro-USDT Sybils (floor = 5/5 = 1).
    function test_A1v_dustSybils_cannotCertify_onQuietBootstrap() public {
        for (uint256 i; i < 5; i++) _dep(_sybil(i), 1);
        vm.warp(block.timestamp + 7 days);
        for (uint256 i; i < 5; i++) {
            _eval(_sybil(i));
            assertFalse(v.sarrafRegistry.isCertified(_sybil(i)), "dust sybil certified");
        }
    }

    /// Staged growth: 4 Sybils/week each holding the current TVL meets floor =
    /// TVL/5 every time; under the `twab > 0` fix this certified 41 sticky
    /// Sybils in 10 weeks for 9.77 USDT in total.
    function test_A1v_stagedSybils_cannotCertifyForDust() public {
        uint256 n;
        for (uint256 i; i < 5; i++) _dep(_sybil(n++), 1);
        uint256 tvl = 5;
        vm.warp(block.timestamp + 7 days);
        for (uint256 i; i < n; i++) _eval(_sybil(i));
        for (uint256 w; w < 9; w++) {
            uint256 d = tvl;
            for (uint256 i; i < 4; i++) {
                _dep(_sybil(n++), d);
                tvl += d;
            }
            vm.warp(block.timestamp + 7 days);
            for (uint256 i = n - 4; i < n; i++) _eval(_sybil(i));
        }
        assertLt(tvl, 10e6, "whole attack cost under 10 USDT");
        uint256 certified;
        for (uint256 i; i < n; i++) if (v.sarrafRegistry.isCertified(_sybil(i))) certified++;
        assertEq(certified, 0, "dust-staged sybils certified");
    }

    /// The floor returns to 0 later, when every sarraf has been redeemed out.
    function test_A1v_dustCannotCertify_afterTvlReturnsToZero() public {
        address s = makeAddr("sarraf");
        _dep(s, 5_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(s);
        assertTrue(v.sarrafRegistry.isCertified(s));
        vm.startPrank(s);
        v.memberRegistry.addMember(s);
        v.pool.issue(s, 5_000e6);
        v.pool.redeem(s, 5_000e6);
        vm.stopPrank();
        assertEq(v.pool.totalDeposits(), 0);

        address x = makeAddr("x");
        _dep(x, 1);
        vm.warp(block.timestamp + 7 days);
        _eval(x);
        assertFalse(v.sarrafRegistry.isCertified(x), "dust certified at zero TVL");
    }

    /// Re-entry after decertification needs real backing again.
    function test_A1v_reentryAfterDecertification_needsBacking() public {
        address s = makeAddr("sarraf");
        _dep(s, 5_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(s);
        vm.startPrank(s);
        v.memberRegistry.addMember(s);
        v.pool.issue(s, 5_000e6);
        v.pool.redeem(s, 5_000e6);
        vm.stopPrank();
        for (uint256 i; i < 3; i++) {
            vm.warp(block.timestamp + 8 days);
            _eval(s);
        }
        assertFalse(v.sarrafRegistry.isCertified(s), "decertified");
        // a dust top-up is refused
        _dep(s, 1);
        vm.warp(block.timestamp + 8 days);
        _eval(s);
        assertFalse(v.sarrafRegistry.isCertified(s), "re-entered without backing");
    }

    /// Boundary: exactly the 5k floor certifies; one unit less does not.
    function test_A1v_minimumEntry_boundary() public {
        address a = makeAddr("a");
        address b = makeAddr("b");
        _dep(a, 5_000e6);
        _dep(b, 5_000e6 - 1);
        vm.warp(block.timestamp + 7 days);
        _eval(a);
        _eval(b);
        assertTrue(v.sarrafRegistry.isCertified(a), "floor sarraf");
        assertFalse(v.sarrafRegistry.isCertified(b), "below minimum");
    }

    /// D-A correction: the $100k sarraf cap bounds OUTSTANDING, not throughput.
    /// A certified sarraf cycles issue-to-self + redeem and recovers any excess
    /// at 0.2%, in one transaction batch. It also stays certified (sticky) at
    /// zero backing afterwards.
    function test_DECISION_A_sarrafCap_doesNotThrottleExcessRecovery() public {
        address s = makeAddr("sarraf");
        _dep(s, 300_000e6);
        vm.warp(block.timestamp + 7 days);
        _eval(s);
        vm.startPrank(s);
        v.memberRegistry.addMember(s);
        for (uint256 i; i < 3; i++) {
            v.pool.issue(s, 100_000e6);
            v.pool.redeem(s, 100_000e6);
        }
        vm.stopPrank();
        assertEq(v.pool.backingOf(s), 0, "all excess recovered");
        assertEq(usdt.balanceOf(s), 300_000e6 - 600e6, "at 0.2%");
        assertTrue(v.sarrafRegistry.isCertified(s), "still certified at zero backing");
    }
}
