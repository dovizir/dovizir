// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {CostTreasury} from "../src/CostTreasury.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";

/// Running costs: documented claims, the sarrafs' 7-day "no" vote weighted by
/// backing, payment oldest first, and what charity may take.
contract CostClaimsTest is Test {
    uint256 internal constant GENESIS = 1_800_000_000;
    bytes32 internal constant DOC = keccak256("invoice.pdf");

    DeployV1.V1 internal v;
    CostTreasury internal costs;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal a = makeAddr("sarrafA"); // 10,000
    address internal b = makeAddr("sarrafB"); // 20,000
    address internal c = makeAddr("sarrafC"); // 30,000
    address internal charity = makeAddr("charity");

    function setUp() public {
        vm.warp(GENESIS);
        usdt = new MockUsdt();
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        costs = v.costs;
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.startPrank(maintainer);
        costs.enableVoting(); // off at deploy; CostVotingSwitch.t.sol covers that
        v.guard.setDefaultSarrafCap(type(uint256).max);
        v.guard.setDefaultWalletCap(type(uint256).max);
        vm.stopPrank();
        _deposit(a, 10_000e6);
        _deposit(b, 20_000e6);
        _deposit(c, 30_000e6);
        _wait(8 days);
        _evaluate(a);
        _evaluate(b);
        _evaluate(c);
    }

    function _wait(uint256 t) internal {
        vm.warp(vm.getBlockTimestamp() + t);
    }

    function _deposit(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _evaluate(address who) internal {
        vm.prank(who);
        Business.evaluate(v.sarrafRegistry);
    }

    function _file(uint256 amount) internal returns (uint256 id) {
        vm.prank(maintainer);
        id = costs.fileClaim(amount, DOC, "https://dovizir.example/invoice.pdf", "servers");
    }

    function _no(address who, uint256 id) internal {
        vm.prank(who);
        costs.voteNo(id);
    }

    function _fill(uint256 amount) internal {
        usdt.mint(address(costs), amount);
    }

    function _listCharity() internal {
        address[] memory w = new address[](1);
        uint16[] memory s = new uint16[](1);
        string[] memory n = new string[](1);
        (w[0], s[0], n[0]) = (charity, 10_000, "C");
        vm.prank(maintainer);
        costs.proposeCharities(w, s, n);
        _wait(30 days);
    }

    function test_silencePasses_andNothingIsPaidBeforeTheWindowEnds() public {
        _fill(50_000e6);
        uint256 id = _file(15_000e6);
        costs.payClaims();
        _wait(7 days - 1);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 0);
        assertEq(costs.claimsDue(), 0);
        _wait(1);
        assertEq(costs.claimsDue(), 15_000e6);
        vm.prank(makeAddr("anyone"));
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 15_000e6, "no fixed cap");
        assertEq(costs.claimsDue(), 0);
        assertEq(costs.claimAt(id).paid, 15_000e6);
        assertEq(costs.totalPaidForCosts(), 15_000e6);
    }

    function test_onlyTheMaintainerFiles_withADocument() public {
        vm.expectRevert("Costs: not maintainer");
        costs.fileClaim(1, DOC, "l", "n");
        vm.startPrank(maintainer);
        vm.expectRevert("Costs: bad amount");
        costs.fileClaim(0, DOC, "l", "n");
        vm.expectRevert("Costs: no document");
        costs.fileClaim(1, bytes32(0), "l", "n");
        vm.expectRevert("Costs: no document");
        costs.fileClaim(1, DOC, "", "n");
        vm.expectRevert("Costs: text too long");
        costs.fileClaim(1, DOC, "l", string(new bytes(201)));
        vm.stopPrank();
    }

    function test_moreThanAThirdRejects_exactlyAThirdDoesNot() public {
        _fill(50_000e6);
        uint256 third = _file(1_000e6); // 20,000 of 60,000 (all net of the charge)
        _no(b, third);
        assertFalse(costs.isRejected(third));
        uint256 more = _file(2_000e6);
        _no(a, more);
        _no(c, more);
        assertTrue(costs.isRejected(more));
        _wait(7 days);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 1_000e6);
        assertEq(costs.claimsDue(), 0, "a rejected claim is not owed");
        assertEq(costs.approvedLastYear(), 1_000e6);
    }

    function test_aRejectedClaimCanOnlyBeFiledAgain_forANewVote() public {
        _fill(50_000e6);
        uint256 id = _file(5_000e6);
        _no(c, id);
        _wait(7 days);
        costs.payClaims();
        assertEq(costs.firstOpenClaim(), 1);
        uint256 again = _file(5_000e6);
        assertEq(costs.claimAt(again).no, 0);
        _wait(7 days);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 5_000e6);
    }

    function test_weightIsFixedAtFiling() public {
        uint256 id = _file(1_000e6);
        uint256 weightB = v.sarrafRegistry.twabOf(b);
        // Money arriving after the filing changes nobody's weight, or the total.
        uint256 total = costs.claimAt(id).totalBacking;
        _deposit(a, 1_000_000e6);
        _wait(6 days);
        _no(a, id);
        assertEq(costs.claimAt(id).no, v.sarrafRegistry.twabAt(a, GENESIS + 8 days));
        assertLt(costs.claimAt(id).no, 10_000e6);
        _no(b, id);
        assertEq(costs.claimAt(id).no, v.sarrafRegistry.twabAt(a, GENESIS + 8 days) + weightB);
        assertEq(costs.claimAt(id).totalBacking, total);
    }

    function test_borrowedBackingJustBeforeFilingBarelyCounts() public {
        _deposit(a, 10_000_000e6);
        _wait(60);
        uint256 id = _file(1_000e6);
        _no(a, id);
        assertLt(costs.claimAt(id).no, 11_000e6, "a minute of a 7-day average");
    }

    function test_totalIsTheSumOfTheSarrafs() public {
        vm.prank(a);
        v.pool.redeem(a, 4_000e6);
        _deposit(b, 5_000e6);
        _wait(3 days);
        uint256 sum = v.sarrafRegistry.twabOf(a) + v.sarrafRegistry.twabOf(b) + v.sarrafRegistry.twabOf(c);
        assertApproxEqAbs(v.sarrafRegistry.totalTwab(), sum, 3);
    }

    function test_whoMayVote() public {
        uint256 id = _file(1_000e6);
        vm.expectRevert("Costs: not a certified sarraf");
        costs.voteNo(id);
        address late = makeAddr("late");
        _deposit(late, 8_000e6);
        vm.prank(late);
        vm.expectRevert("Costs: not a certified sarraf");
        costs.voteNo(id);
        _no(a, id);
        vm.prank(a);
        vm.expectRevert("Costs: already voted");
        costs.voteNo(id);
        _wait(7 days);
        vm.prank(b);
        vm.expectRevert("Costs: voting closed");
        costs.voteNo(id);
    }

    function test_certifiedAfterFilingWithNoHistoryHasNoVote() public {
        uint256 id = _file(1_000e6);
        address late = makeAddr("late");
        _deposit(late, 80_000e6);
        _wait(6 days);
        _wait(22 hours);
        _evaluate(late);
        // It held nothing before the claim was filed.
        if (v.sarrafRegistry.isCertified(late)) {
            vm.prank(late);
            vm.expectRevert("Costs: no backing when filed");
            costs.voteNo(id);
        }
    }

    function test_whatCannotBePaidStaysOwed_oldestFirst() public {
        _fill(3_000e6);
        uint256 first = _file(5_000e6);
        uint256 second = _file(2_000e6);
        _wait(7 days);
        uint256 free = costs.funds();
        costs.payClaims();
        assertEq(costs.claimAt(first).paid, free);
        assertEq(costs.claimAt(second).paid, 0);
        assertEq(costs.claimsDue(), 7_000e6 - free);
        _fill(3_000e6);
        costs.payClaims();
        assertEq(costs.claimAt(first).paid, 5_000e6);
        assertGt(costs.claimAt(second).paid, 0);
        _fill(3_000e6);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 7_000e6);
        assertEq(costs.firstOpenClaim(), 2);
    }

    function test_withdrawn_inTheVoteOrWhileOwed() public {
        _fill(1_000e6);
        uint256 first = _file(5_000e6);
        uint256 second = _file(2_000e6);
        vm.expectRevert("Costs: not maintainer");
        costs.withdrawClaim(second);
        vm.prank(maintainer);
        costs.withdrawClaim(second);
        vm.prank(a);
        vm.expectRevert("Costs: voting closed");
        costs.voteNo(second);
        _wait(7 days);
        costs.payClaims();
        uint256 paid = costs.claimAt(first).paid;
        vm.prank(maintainer);
        costs.withdrawClaim(first);
        assertEq(costs.claimsDue(), 0);
        assertEq(costs.approvedLastYear(), paid, "only what was paid counts");
        vm.prank(maintainer);
        vm.expectRevert("Costs: nothing to withdraw");
        costs.withdrawClaim(first);
    }

    function test_atMostFiveFilingsPerWindow_withdrawnOnesCount() public {
        for (uint256 i; i < 5; ++i) {
            _file(1e6);
        }
        vm.startPrank(maintainer);
        costs.withdrawClaim(0);
        vm.expectRevert("Costs: too many open claims");
        costs.fileClaim(1, DOC, "l", "n");
        vm.stopPrank();
        _wait(7 days);
        _file(1e6);
    }

    function test_payingNeverTouchesGasCredit() public {
        uint256 gas = costs.totalGasCredit();
        assertGt(gas, 0);
        _file(1_000_000e6);
        _wait(7 days);
        costs.payClaims();
        assertEq(usdt.balanceOf(address(costs)), gas);
    }

    function test_charityTakesOnlyAboveTheReserveAndWhatIsOwed() public {
        _listCharity();
        _fill(300_000e6);
        _file(150_000e6);
        _wait(7 days);
        // Approved, unpaid: 150k is owed and the last year's 150k is the reserve.
        assertEq(costs.reserve(), 150_000e6);
        costs.distribute();
        assertEq(costs.funds(), 300_000e6);
        costs.payClaims();
        assertEq(costs.funds(), 150_000e6, "a year of costs stays");
        _wait(366 days);
        assertEq(costs.reserve(), 100_000e6);
        costs.distribute();
        assertEq(costs.funds(), 100_000e6);
    }

    function test_aBigOwedClaimBlocksCharity() public {
        _listCharity();
        _file(500_000e6);
        _wait(7 days);
        _fill(400_000e6);
        vm.expectRevert("Costs: nothing to give");
        costs.distribute();
    }

    function test_gas_voteAndDistributeStayCheapAfterAYearOfClaims() public {
        _listCharity();
        for (uint256 i; i < 60; ++i) {
            _file(1e6);
            _wait(6 days);
        }
        _fill(200_000e6);
        uint256 id = _file(1e6);
        vm.cool(address(costs));
        vm.cool(address(v.sarrafRegistry));
        vm.prank(a);
        uint256 g = gasleft();
        costs.voteNo(id);
        g -= gasleft();
        emit log_named_uint("voteNo gas", g);
        assertLt(g, 300_000);
        g = gasleft();
        costs.payClaims();
        emit log_named_uint("payClaims gas, 60 backlog", g - gasleft());
        vm.cool(address(costs));
        g = gasleft();
        costs.distribute();
        g -= gasleft();
        emit log_named_uint("distribute gas, a year of claims", g);
        assertLt(g, 1_500_000);
    }

    // --------------------------------- review of PR #126: the vote stays on

    /// The whole claim is opposed by everyone, and so is not paid.
    function _blocked(uint256 id) internal {
        assertTrue(costs.isRejected(id));
        _wait(7 days);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 0);
    }

    /// A desk Dovizir suspended still votes on Dovizir's own costs.
    function test_suspendedDesksStillVote() public {
        _fill(500_000e6);
        vm.startPrank(maintainer);
        v.sarrafRegistry.suspend(b, "x");
        v.sarrafRegistry.suspend(c, "x");
        vm.stopPrank();
        _wait(7 days);
        assertTrue(v.sarrafRegistry.isSuspended(b) && v.sarrafRegistry.isSuspended(c));
        uint256 id = _file(500_000e6);
        _no(b, id);
        _no(c, id);
        _blocked(id);
    }

    /// Nor does losing certification silence a desk (mocked: the vote asks only
    /// whether it was ever certified).
    function test_votingIgnoresCertificationAtTheTimeOfTheVote() public {
        _fill(500_000e6);
        uint256 id = _file(500_000e6);
        address reg = address(v.sarrafRegistry);
        vm.mockCall(reg, abi.encodeWithSignature("isCertified(address)"), abi.encode(false));
        vm.mockCall(reg, abi.encodeWithSignature("isLive(address)"), abi.encode(false));
        _no(b, id);
        _no(c, id);
        _blocked(id);
    }

    function test_aFloorRiseDoesNotSilenceAnyone() public {
        _fill(500_000e6);
        vm.prank(maintainer);
        v.sarrafRegistry.setFloor(50_000e6);
        _wait(60 days);
        assertFalse(v.sarrafRegistry.isLive(c));
        uint256 id = _file(500_000e6);
        _no(b, id);
        _no(c, id);
        _blocked(id);
    }

    /// Redeemed or moved away after the filing: the weight stays, and so does the vote.
    function test_backingLeavingAfterFilingKeepsTheVote() public {
        _fill(500_000e6);
        uint256 id = _file(500_000e6);
        uint256 w = v.sarrafRegistry.twabAt(c, block.timestamp);
        _wait(24 hours);
        vm.prank(c);
        v.pool.redeem(c, 26_000e6);
        assertFalse(v.sarrafRegistry.isLive(c));
        _no(c, id);
        assertEq(costs.claimAt(id).no, w);
        _blocked(id);
    }
}
