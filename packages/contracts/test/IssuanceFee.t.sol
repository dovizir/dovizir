// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";

/// The maintainer's issuance fee on the exact DeployV1 stack: volume-latched
/// activation, early-adopter exemption, lower-only rate, fee treasury.
contract IssuanceFeeTest is Test {
    uint256 internal constant M = 1_000_000e6;
    uint256 internal constant GENESIS = 1_800_000_000;

    DeployV1 internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal other = makeAddr("other");
    address internal member = makeAddr("member");
    address internal member2 = makeAddr("member2");

    event IssuanceFeeActivated(uint256 totalIssued);
    event IssuanceFeeCharged(address indexed sarraf, address indexed to, uint256 amount, uint256 fee);
    event IssuanceFeeLowered(uint256 bps);

    function setUp() public {
        vm.warp(GENESIS);
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        vm.startPrank(maintainer);
        v.guard.setDefaultSarrafCap(type(uint256).max);
        v.guard.setDefaultWalletCap(type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers

    function _deposit(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who, address mem, uint256 amount) internal {
        _deposit(who, amount);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.startPrank(who);
        v.sarrafRegistry.evaluate();
        v.memberRegistry.addMember(mem);
        vm.stopPrank();
        assertTrue(v.sarrafRegistry.isCertified(who), "certify");
    }

    function _issue(address who, address to, uint256 amount) internal {
        vm.prank(who);
        v.pool.issue(to, amount);
    }

    /// Push the network over $10M with `sarraf`'s own issuance.
    function _activate() internal {
        _issue(sarraf, member, 10 * M + 1 - v.pool.totalIssued());
        assertGt(v.pool.feeActivatedAt(), 0, "active");
    }

    function _free(address who) internal view returns (uint256) {
        return v.pool.backingOf(who) - v.pool.outstandingOf(who);
    }

    // ------------------------------------------------------------- activation

    function test_freeUntilVolumeExceedsTenMillion() public {
        _certify(sarraf, member, 20 * M);
        _issue(sarraf, member, 10 * M); // exactly $10M does not EXCEED it
        assertEq(v.pool.feeActivatedAt(), 0);
        assertEq(v.pool.issuanceFee(sarraf, M), 0);
        assertEq(usdt.balanceOf(address(v.treasury)), 0);
        assertEq(v.pool.backingOf(sarraf), 20 * M);
    }

    function test_crossingIssueIsFree_nextOnePays() public {
        _certify(sarraf, member, 20 * M);
        _issue(sarraf, member, 9 * M);
        vm.expectEmit(address(v.pool));
        emit IssuanceFeeActivated(12 * M);
        _issue(sarraf, member, 3 * M);
        assertEq(v.pool.feeActivatedAt(), vm.getBlockTimestamp());
        assertEq(usdt.balanceOf(address(v.treasury)), 0, "crossing issue is free");
        assertEq(v.pool.backingOf(sarraf), 20 * M);

        // Same block: already active. (This sarraf is exempt; another is not.)
        _certify(other, member2, 2 * M);
        vm.expectEmit(address(v.pool));
        emit IssuanceFeeCharged(other, member2, M, 1_000e6);
        _issue(other, member2, M);
        assertEq(v.iou.balanceOf(member2, uint256(uint160(other))), M, "recipient gets the full amount");
        assertEq(usdt.balanceOf(address(v.treasury)), 1_000e6);
        assertEq(v.pool.backingOf(other), 2 * M - 1_000e6, "fee is not backing");
        assertEq(v.pool.totalDeposits(), usdt.balanceOf(address(v.pool)));
        assertEq(v.fund.totalReserves(), 0, "the fund's 50/50 books are untouched");
    }

    function test_latchIsOneWay() public {
        _certify(sarraf, member, 20 * M);
        _activate();
        uint64 at = v.pool.feeActivatedAt();
        uint256 total = v.pool.totalIssued();
        vm.prank(member);
        v.pool.redeem(sarraf, 10 * M);
        assertEq(v.pool.totalIssued(), total, "redeeming never lowers the counter");
        assertEq(v.pool.feeActivatedAt(), at);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _issue(sarraf, member, 1e6);
        assertEq(v.pool.feeActivatedAt(), at, "not re-stamped");
    }

    function test_rounding_upAndNeverAtZeroRate() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        assertEq(v.pool.issuanceFee(other, 1), 1, "dust pays one unit");
        assertEq(v.pool.issuanceFee(other, 1_000), 1);
        assertEq(v.pool.issuanceFee(other, 1_001), 2);
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        assertEq(v.pool.issuanceFee(other, 1), 0);
        _issue(other, member2, 2 * M); // every last unit of backing
        assertEq(usdt.balanceOf(address(v.treasury)), 0);
    }

    function test_failsCleanlyWithoutFreeBackingForTheFee() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 5 * M);
        _issue(other, member2, 5 * M - 1_001e6); // leaves 1,001 free
        _activate();
        vm.warp(vm.getBlockTimestamp() + 182 days); // past other's exemption
        vm.prank(other);
        vm.expectRevert("ReservePool: free backing below fee");
        v.pool.issue(member2, 1_001e6);
        vm.prank(other);
        vm.expectRevert("ReservePool: unfunded issuance");
        v.pool.issue(member2, 1_001e6 + 1);
        assertEq(v.pool.outstandingOf(other), 5 * M - 1_001e6);
        assertEq(v.pool.totalIssued(), 10 * M + 1, "a failed issue counts nothing");

        _issue(other, member2, 1_000e6); // 1,000 + 1 fee == backing exactly
        assertEq(_free(other), 0);
        assertEq(v.pool.withdrawableExcessOf(other), 0);
    }

    function test_feeLowersTwabAndWithdrawable() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        _issue(other, member2, M);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        assertEq(v.sarrafRegistry.twabOf(other), 2 * M - 1_000e6);
    }

    // ------------------------------------------------------------------- rate

    function test_rateStartsAtCeiling_onlyLowers_onlyMaintainer() public {
        assertEq(v.guard.issuanceFeeBps(), 10);
        assertEq(v.guard.MAX_ISSUANCE_FEE_BPS(), 10);
        vm.expectRevert("Guard: not maintainer");
        v.guard.lowerIssuanceFee(5);

        vm.startPrank(maintainer);
        vm.expectRevert("Guard: not a decrease");
        v.guard.lowerIssuanceFee(10);
        vm.expectRevert("Guard: not a decrease");
        v.guard.lowerIssuanceFee(11);
        vm.expectEmit(address(v.guard));
        emit IssuanceFeeLowered(4);
        v.guard.lowerIssuanceFee(4); // allowed before activation, and it sticks
        vm.expectRevert("Guard: not a decrease");
        v.guard.lowerIssuanceFee(10); // not even back
        vm.stopPrank();

        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        assertEq(v.pool.issuanceFee(other, M), 400e6);
    }

    // --------------------------------------------------------- early adopters

    function test_earlyAdopter_exemptForExactly182Days() public {
        _certify(sarraf, member, 20 * M);
        _issue(sarraf, member, 100_000e6 + 1);
        assertTrue(v.pool.isEarlyAdopter(sarraf));
        assertFalse(v.pool.isFeeExempt(sarraf), "nothing to be exempt from yet");

        _certify(other, member2, 20 * M);
        _issue(other, member2, 10 * M);
        uint256 at = v.pool.feeActivatedAt();
        assertGt(at, 0);

        assertTrue(v.pool.isFeeExempt(sarraf));
        _issue(sarraf, member, M);
        assertEq(usdt.balanceOf(address(v.treasury)), 0);
        vm.warp(at + 182 days - 1);
        assertTrue(v.pool.isFeeExempt(sarraf));
        vm.warp(at + 182 days);
        assertFalse(v.pool.isFeeExempt(sarraf));
        _issue(sarraf, member, M);
        assertEq(usdt.balanceOf(address(v.treasury)), 1_000e6);
    }

    function test_earlyAdopter_needsMoreThan100kBeforeActivation() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _issue(other, member2, 100_000e6); // not MORE than
        _activate();
        _issue(other, member2, 500_000e6); // after activation: does not count
        assertEq(v.pool.issuedBeforeFee(other), 100_000e6);
        assertFalse(v.pool.isEarlyAdopter(other));
        assertFalse(v.pool.isFeeExempt(other));
        assertEq(usdt.balanceOf(address(v.treasury)), 500e6);
    }

    function test_earlyAdopter_certificationWindow() public {
        uint256 deployed = v.pool.deployedAt();
        _deposit(sarraf, 20 * M);
        _deposit(other, 20 * M);
        vm.warp(deployed + 182 days); // the last second inside
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        vm.warp(deployed + 182 days + 1);
        vm.prank(other);
        v.sarrafRegistry.evaluate();
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(other);
        v.memberRegistry.addMember(member2);
        _issue(sarraf, member, M);
        _issue(other, member2, M);
        assertTrue(v.pool.isEarlyAdopter(sarraf));
        assertFalse(v.pool.isEarlyAdopter(other));
    }

    // --------------------------------------------------- migration is not issuance

    function test_migrate_neitherChargedNorCounted() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _issue(other, member2, M);
        _activate();
        uint256 total = v.pool.totalIssued();
        // Drain `other` below its threshold so it can be decertified.
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(other);
        v.pool.withdrawExcess(M);
        for (uint256 i; i < 4; ++i) {
            vm.warp(vm.getBlockTimestamp() + 7 days);
            if (v.sarrafRegistry.isCertified(other)) {
                vm.prank(maintainer);
                v.sarrafRegistry.evaluateFor(other);
            }
        }
        if (v.sarrafRegistry.isCertified(other)) {
            vm.prank(member2);
            v.pool.redeem(other, M - 1_000e6);
            for (uint256 i; i < 4; ++i) {
                vm.warp(vm.getBlockTimestamp() + 7 days);
                if (v.sarrafRegistry.isCertified(other)) {
                    vm.prank(maintainer);
                    v.sarrafRegistry.evaluateFor(other);
                }
            }
        }
        assertFalse(v.sarrafRegistry.isCertified(other), "decertified");
        uint256 bal = v.iou.balanceOf(member2, uint256(uint160(other)));
        assertGt(bal, 0);
        vm.prank(sarraf);
        v.sarrafRegistry.setAccepting(true);
        uint256 treasury = usdt.balanceOf(address(v.treasury));
        uint256 backing = v.pool.backingOf(sarraf);
        uint256 own = v.pool.issuedBeforeFee(sarraf);
        vm.startPrank(member2);
        v.iou.setApprovalForAll(address(v.pool), true);
        v.pool.migrate(other, sarraf, bal);
        vm.stopPrank();
        assertEq(v.pool.totalIssued(), total);
        assertEq(v.pool.issuedBeforeFee(sarraf), own);
        assertEq(usdt.balanceOf(address(v.treasury)), treasury);
        assertEq(v.pool.backingOf(sarraf), backing + bal);
    }

    // ------------------------------------------------------------ wash cost

    /// Issue/redeem cycling is the cheapest way to manufacture volume: the
    /// 0.9% redeem fee is its price, on a fraction of the volume in capital.
    function test_washCost() public {
        _certify(sarraf, member, 1_000e6);
        _deposit(sarraf, 99_000e6);
        uint256 spent;
        while (v.pool.feeActivatedAt() == 0) {
            _issue(sarraf, member, 100_000e6);
            vm.prank(member);
            v.pool.redeem(sarraf, 100_000e6);
            uint256 lost = 900e6;
            spent += lost;
            vm.prank(member);
            usdt.transfer(sarraf, 100_000e6 - lost);
            vm.startPrank(sarraf);
            usdt.approve(address(v.pool), 100_000e6 - lost);
            v.pool.deposit(100_000e6 - lost);
            vm.stopPrank();
            _deposit(sarraf, lost); // top up what the fee took
        }
        assertEq(spent, 90_900e6, "101 cycles of $900");
        assertTrue(v.pool.isFeeExempt(sarraf), "and it earned the exemption on the way");
    }

    // ------------------------------------------------------------- treasury

    function test_treasury_paysFeesOnlyAfterDelay_andFundIsUntouched() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        _issue(other, member2, M);
        vm.prank(member2);
        v.pool.redeem(other, 100_000e6); // the fund gets its own 0.9%
        uint256 reserves = v.fund.totalReserves();

        vm.expectRevert("Treasury: not maintainer");
        v.treasury.proposeFees(address(this), 1_000e6, "x");
        vm.prank(maintainer);
        uint256 id = v.treasury.proposeFees(maintainer, 1_000e6, "issuance fees");
        assertTrue(v.treasury.fromFees(id));
        vm.expectRevert("Treasury: delay not over");
        v.treasury.execute(id);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        v.treasury.execute(id);
        assertEq(usdt.balanceOf(maintainer), 1_000e6);
        assertEq(v.fund.totalReserves(), reserves);
        assertEq(usdt.balanceOf(address(v.fund)), reserves);
        vm.expectRevert("Treasury: no payout");
        v.treasury.execute(id);

        // A fee payout can never reach the fund's money.
        vm.prank(maintainer);
        id = v.treasury.proposeFees(maintainer, 1, "too much");
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.expectRevert();
        v.treasury.execute(id);
    }

    function test_poolTreasuryWiring_onceByDeployer() public {
        assertEq(v.pool.feeTreasury(), address(v.treasury));
        vm.prank(address(dep)); // the deploying context
        vm.expectRevert("ReservePool: treasury already set");
        v.pool.initFeeTreasury(address(this));
        vm.prank(other);
        vm.expectRevert("ReservePool: only deployer");
        v.pool.initFeeTreasury(address(this));
    }

    // ------------------------------------------------------------------- fuzz

    function testFuzz_chargedIssue_solventAndExact(uint256 amount, uint256 bps) public {
        bps = bound(bps, 0, 9);
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(bps);
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        amount = bound(amount, 1, 2 * M);
        uint256 fee = (amount * bps + 9_999) / 10_000;
        if (amount + fee > 2 * M) {
            vm.expectRevert("ReservePool: free backing below fee");
            _issue(other, member2, amount);
            return;
        }
        _issue(other, member2, amount);
        assertEq(v.pool.backingOf(other), 2 * M - fee);
        assertGe(v.pool.backingOf(other), v.pool.outstandingOf(other));
        assertEq(usdt.balanceOf(address(v.pool)), v.pool.totalDeposits());
        assertEq(usdt.balanceOf(address(v.treasury)), fee);
        assertEq(fee == 0, bps == 0);
    }

    /// The desk's sponsored op runs `issue` inside the paymaster's call-gas
    /// cap (400k on Celo); the worst case is a charged one with cold slots.
    function test_gas_chargedIssueFitsTheSponsoredCallCap() public {
        _certify(sarraf, member, 20 * M);
        _certify(other, member2, 2 * M);
        _activate();
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.cool(address(v.pool));
        vm.cool(address(v.sarrafRegistry));
        vm.cool(address(v.iou));
        vm.cool(address(v.guard));
        vm.cool(address(usdt));
        vm.cool(address(v.memberRegistry));
        vm.prank(other);
        uint256 g = gasleft();
        v.pool.issue(member2, M);
        g -= gasleft();
        emit log_named_uint("charged issue gas", g);
        assertLt(g, 300_000);
    }
}
