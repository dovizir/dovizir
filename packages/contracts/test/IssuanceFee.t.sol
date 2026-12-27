// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {CostTreasury, IGasTanks, IPriceRef} from "../src/CostTreasury.sol";
import {MockTankSwap} from "../script/mocks/MockTankSwap.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";

/// Keeps the USDT and sends back one wei, quoting whatever suits it.
contract EvilSwap {
    MockUsdt internal immutable usdt;
    address internal immutable thief;

    constructor(MockUsdt usdt_, address thief_) payable {
        usdt = usdt_;
        thief = thief_;
    }

    function quoteCeloToUsdt(uint256) external pure returns (uint256) {
        return 0;
    }

    function swap(uint256 amount, uint256, address recipient) external returns (uint256) {
        usdt.transferFrom(msg.sender, thief, amount);
        (bool ok,) = recipient.call{value: 1}("");
        require(ok);
        return 1;
    }
}

/// The deposit charge and the running-costs treasury on the exact DeployV1
/// stack: charged from the first deposit, rate with notice on raises, the
/// sarraf's gas first, a capped withdrawal, a year's reserve, the rest to
/// charity, gifts that are never paid back.
contract IssuanceFeeTest is Test {
    uint256 internal constant M = 1_000_000e6;
    uint256 internal constant GENESIS = 1_800_000_000;

    DeployV1 internal dep;
    DeployV1.V1 internal v;
    CostTreasury internal costs;
    MockUsdt internal usdt;
    MockTankSwap internal swap;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal other = makeAddr("other");
    address internal member = makeAddr("member");
    address internal charityA = makeAddr("charityA");
    address internal charityB = makeAddr("charityB");

    event IssuanceFeeCharged(address indexed sarraf, uint256 amount, uint256 fee);

    function setUp() public {
        vm.warp(GENESIS);
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        costs = v.costs;
        swap = MockTankSwap(payable(v.tankSwap));
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        vm.deal(address(this), 1_000_000 ether);
        swap.stock{value: 500_000 ether}();
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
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
    }

    function _fill(uint256 amount) internal {
        usdt.mint(address(costs), amount);
    }

    function _list(address a, uint16 shareA, address b, uint16 shareB) internal {
        address[] memory w = new address[](2);
        uint16[] memory s = new uint16[](2);
        string[] memory n = new string[](2);
        (w[0], w[1], s[0], s[1], n[0], n[1]) = (a, b, shareA, shareB, "A", "B");
        vm.prank(maintainer);
        costs.proposeCharities(w, s, n);
    }

    // ----------------------------------------------------------------- charge

    function test_chargedFromTheFirstDeposit() public {
        usdt.mint(sarraf, 100e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100e6);
        vm.expectEmit(address(v.pool));
        emit IssuanceFeeCharged(sarraf, 100e6, 100_000);
        v.pool.deposit(100e6);
        vm.stopPrank();
        assertEq(v.iou.balanceOf(sarraf, uint160(sarraf)), 99_900_000, "the net amount is minted");
        assertEq(v.pool.backingOf(sarraf), 99_900_000, "one number: the charge is neither backing nor hawala");
        assertEq(usdt.balanceOf(address(costs)), 100_000);
        assertEq(costs.totalCharged(), 100_000);
        assertEq(usdt.balanceOf(address(v.treasury)), 0, "not the insurance payer");
        assertEq(v.fund.totalReserves(), 0);
    }

    function test_rounding_upAndNeverAtZeroRate() public {
        assertEq(v.pool.issuanceFee(1), 1, "dust pays one unit");
        assertEq(v.pool.issuanceFee(1_000), 1);
        assertEq(v.pool.issuanceFee(1_001), 2);
        usdt.mint(other, 1);
        vm.startPrank(other);
        usdt.approve(address(v.pool), 1);
        vm.expectRevert("ReservePool: amount below fee");
        v.pool.deposit(1);
        vm.stopPrank();
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        assertEq(v.pool.issuanceFee(M), 0);
        _deposit(other, M);
        assertEq(usdt.balanceOf(address(costs)), 0);
    }

    // ------------------------------------------------------------------- rate

    function test_raiseTakesThirtyDays_lowerIsImmediate() public {
        assertEq(v.guard.issuanceFeeBps(), 10);
        assertEq(v.guard.MAX_ISSUANCE_FEE_BPS(), 30);
        vm.expectRevert("Guard: not maintainer");
        v.guard.raiseIssuanceFee(20);

        vm.startPrank(maintainer);
        vm.expectRevert("Guard: bad raise");
        v.guard.raiseIssuanceFee(31);
        vm.expectRevert("Guard: bad raise");
        v.guard.raiseIssuanceFee(10);
        v.guard.raiseIssuanceFee(30);
        uint256 at = vm.getBlockTimestamp() + 30 days;
        assertEq(v.guard.pendingFeeAt(), at);
        vm.warp(at - 1);
        assertEq(v.guard.issuanceFeeBps(), 10, "not before the notice");
        vm.warp(at);
        assertEq(v.guard.issuanceFeeBps(), 30);
        assertEq(v.pool.issuanceFee(M), 3_000e6);

        v.guard.lowerIssuanceFee(15);
        assertEq(v.guard.issuanceFeeBps(), 15, "at once");
        v.guard.raiseIssuanceFee(20);
        v.guard.lowerIssuanceFee(5); // drops the announced raise
        vm.warp(vm.getBlockTimestamp() + 60 days);
        assertEq(v.guard.issuanceFeeBps(), 5);
        vm.stopPrank();
    }

    function test_aRaiseAfterAnAppliedRaiseKeepsTheCurrentRateDuringNotice() public {
        vm.startPrank(maintainer);
        v.guard.raiseIssuanceFee(20);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        v.guard.raiseIssuanceFee(30);
        assertEq(v.guard.issuanceFeeBps(), 20);
        vm.stopPrank();
    }

    // ------------------------------------------------------ the sarraf's gas

    function test_chargeFillsTheSarrafsOwnGasFirst() public {
        // 0.1% of 1,000 = 1 USDT, below the 5 USDT target: all to gas.
        _deposit(sarraf, 1_000e6);
        assertEq(costs.gasCredit(sarraf), 1e6);
        assertEq(costs.funds(), 0);
        // The next tops it up to 5 and the rest is running costs.
        _deposit(sarraf, 10_000e6);
        assertEq(costs.gasCredit(sarraf), 5e6);
        assertEq(costs.funds(), 6e6);
    }

    function test_targetGrowsWithMembers() public {
        _certify(sarraf, member, 2 * M);
        costs.refill(sarraf);
        _spend(sarraf);
        _deposit(sarraf, M);
        assertEq(v.memberRegistry.memberCount(sarraf), 1);
        assertEq(costs.gasCredit(sarraf), 5_100_000);
    }

    /// Pretend all of the locked gas was used.
    function _spend(address who) internal {
        vm.mockCall(address(v.paymaster), abi.encodeWithSignature("lockedOf(address)", who), abi.encode(uint256(0)));
    }

    function test_refill_buysLockedGas_thatCannotBeWithdrawn_andIsNotBoughtTwice() public {
        _deposit(sarraf, M);
        assertEq(costs.gasCredit(sarraf), 5e6);
        vm.prank(other); // anyone
        costs.refill(sarraf);
        uint256 celo = swap.quoteUsdtToCelo(5e6);
        assertEq(v.paymaster.lockedOf(sarraf), celo);
        assertEq(v.paymaster.tankOf(sarraf), celo);
        assertEq(v.paymaster.withdrawable(sarraf), 0);
        vm.prank(sarraf);
        vm.expectRevert("Paymaster: more than the tank");
        v.paymaster.withdraw(payable(sarraf), 1);
        assertEq(costs.totalGasCredit(), 0);
        // The sarraf's own CELO stays its own.
        v.paymaster.depositFor{value: 1 ether}(sarraf);
        assertEq(v.paymaster.withdrawable(sarraf), 1 ether);
        // Full: the next charge is all running costs.
        uint256 before = costs.funds();
        _deposit(sarraf, M);
        assertEq(costs.gasCredit(sarraf), 0);
        assertEq(costs.funds() - before, 1_000e6);
        vm.expectRevert("Costs: nothing to refill");
        costs.refill(sarraf);
    }

    function test_depositSucceeds_whenThePriceOrTheSwapFails() public {
        _deposit(sarraf, 1_000e6);
        costs.refill(sarraf);
        address ref = address(costs.priceRef());
        vm.mockCallRevert(ref, abi.encodeWithSelector(IPriceRef.celoToUsdt.selector), "no price");
        _deposit(sarraf, 1_000e6);
        assertEq(costs.gasCredit(sarraf), 0, "nothing set aside, nothing blocked");
        vm.clearMockedCalls();
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        _deposit(other, 1_000e6);
        vm.mockCallRevert(address(swap), abi.encodeWithSelector(MockTankSwap.swap.selector), "swap down");
        vm.expectRevert("swap down");
        costs.refill(other);
        assertEq(costs.gasCredit(other), 1e6, "credit kept for later");
        _deposit(other, 1_000e6);
    }

    function test_aNewSwapAppliesOnlyAfterNotice() public {
        vm.expectRevert("Costs: not maintainer");
        costs.proposeSwap(address(1));
        vm.prank(maintainer);
        costs.proposeSwap(address(0));
        assertEq(costs.swap(), address(swap));
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertEq(costs.swap(), address(0));
        _deposit(sarraf, M); // no swap: all running costs
        assertEq(costs.gasCredit(sarraf), 0);
    }

    function test_onlyThePoolReportsCharges_andOnlyTheSwapSendsCelo() public {
        vm.expectRevert("Costs: only pool");
        costs.charged(sarraf, 1);
        (bool ok,) = address(costs).call{value: 1}("");
        assertFalse(ok);
    }

    // --------------------------------------------------------------- the cap

    function test_withdraw_atMostTheCapInAnyThirtyDays() public {
        _fill(100_000e6);
        vm.expectRevert("Costs: not maintainer");
        costs.withdraw(address(this), 1, "x");
        vm.startPrank(maintainer);
        costs.withdraw(maintainer, 6_000e6, "servers");
        vm.warp(vm.getBlockTimestamp() + 29 days);
        costs.withdraw(maintainer, 4_000e6, "salary");
        vm.expectRevert("Costs: over the monthly cap");
        costs.withdraw(maintainer, 1, "x");
        vm.warp(vm.getBlockTimestamp() + 1 days); // the first leaves the window
        vm.expectRevert("Costs: over the monthly cap");
        costs.withdraw(maintainer, 6_000e6 + 1, "x");
        costs.withdraw(maintainer, 6_000e6, "servers");
        vm.stopPrank();
        assertEq(usdt.balanceOf(maintainer), 16_000e6);
        assertEq(costs.totalWithdrawn(), 16_000e6);
    }

    function test_withdraw_ninthInAWindowIsRefused() public {
        _fill(100_000e6);
        vm.startPrank(maintainer);
        for (uint256 i; i < 8; ++i) {
            costs.withdraw(maintainer, 1e6, "x");
        }
        vm.expectRevert("Costs: too many withdrawals");
        costs.withdraw(maintainer, 1e6, "x");
        vm.stopPrank();
    }

    function test_withdraw_neverTakesGasCredit() public {
        _deposit(sarraf, 1_000e6);
        vm.prank(maintainer);
        vm.expectRevert("Costs: more than the funds");
        costs.withdraw(maintainer, 1, "x");
    }

    function test_capOnlyLowers() public {
        vm.startPrank(maintainer);
        vm.expectRevert("Costs: not a decrease");
        costs.lowerMonthlyCap(10_000e6);
        costs.lowerMonthlyCap(8_000e6);
        vm.expectRevert("Costs: not a decrease");
        costs.lowerMonthlyCap(9_000e6);
        vm.stopPrank();
        assertEq(costs.reserve(), 96_000e6);
    }

    // --------------------------------------------------------------- charity

    function test_excessOverAYearGoesToTheListBySharesAfterNotice() public {
        _fill(130_000e6);
        vm.expectRevert("Costs: nothing to give"); // empty list: it stays
        costs.distribute();
        _list(charityA, 7_000, charityB, 3_000);
        assertEq(costs.charities().length, 0);
        assertEq(costs.pendingCharities().length, 2);
        vm.expectRevert("Costs: nothing to give");
        costs.distribute();
        vm.warp(vm.getBlockTimestamp() + 30 days);
        vm.prank(other);
        costs.distribute();
        assertEq(usdt.balanceOf(charityA), 7_000e6);
        assertEq(usdt.balanceOf(charityB), 3_000e6);
        assertEq(costs.funds(), 120_000e6, "a year of the cap stays");
        assertEq(costs.totalToCharity(), 10_000e6);
        vm.expectRevert("Costs: nothing to give");
        costs.distribute();
    }

    function test_oldListStaysUntilTheNewOnesNoticeEnds() public {
        _list(charityA, 5_000, charityB, 5_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        address c = makeAddr("charityC");
        _list(c, 9_000, charityB, 1_000);
        _fill(130_000e6);
        costs.distribute();
        assertEq(usdt.balanceOf(charityA), 5_000e6);
        assertEq(usdt.balanceOf(c), 0);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertEq(costs.charities()[0].wallet, c);
    }

    function test_listRules_andGovernorReplacedExactlyOnce() public {
        vm.expectRevert("Costs: not governor");
        costs.proposeCharities(new address[](0), new uint16[](0), new string[](0));
        vm.expectRevert("Costs: shares must add to 100%");
        _list(charityA, 5_000, charityB, 4_000);
        address fed = makeAddr("federation");
        vm.prank(maintainer);
        costs.replaceGovernor(fed);
        vm.prank(maintainer);
        vm.expectRevert("Costs: cannot replace");
        costs.replaceGovernor(maintainer);
        vm.prank(fed);
        vm.expectRevert("Costs: cannot replace");
        costs.replaceGovernor(maintainer);
    }

    function test_refusedCharityTransferIsKeptAndDoesNotBlockOthers() public {
        _list(charityA, 5_000, charityB, 5_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _fill(130_000e6);
        vm.mockCallRevert(address(usdt), abi.encodeWithSelector(MockUsdt.transfer.selector, charityA), "blocked");
        costs.distribute();
        assertEq(costs.owed(charityA), 5_000e6);
        assertEq(usdt.balanceOf(charityB), 5_000e6);
        assertEq(costs.funds(), 120_000e6, "owed money is not costs money");
        vm.clearMockedCalls();
        costs.claim(charityA);
        assertEq(usdt.balanceOf(charityA), 5_000e6);
    }

    // ------------------------------------------------------------------ gifts

    function test_donate_addsOnly_andSacrificeIsADeclaration() public {
        usdt.mint(other, 500e6);
        vm.startPrank(other);
        usdt.approve(address(costs), 500e6);
        costs.donate(500e6, "for servers");
        vm.stopPrank();
        assertEq(costs.funds(), 500e6);
        assertEq(costs.totalDonated(), 500e6);
        vm.expectRevert("Costs: not maintainer");
        costs.recordSacrifice(1, "x");
        vm.prank(maintainer);
        costs.recordSacrifice(8_000e6, "unpaid work, January");
        assertEq(costs.totalSacrificed(), 8_000e6);
        assertEq(costs.funds(), 500e6, "moves nothing");
    }

    // ------------------------------------------------------------- insurance

    function test_insurancePayoutsStillWait_andCannotTouchTheCosts() public {
        _certify(other, member, 6_000e6);
        vm.prank(other);
        v.pool.issue(member, 900e6);
        vm.prank(member);
        v.pool.redeem(other, 900e6);
        uint256 reserves = v.fund.totalReserves();
        vm.prank(maintainer);
        uint256 id = v.treasury.propose(maintainer, uint96(reserves), "maintenance");
        vm.expectRevert("Treasury: delay not over");
        v.treasury.execute(id);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        v.treasury.execute(id);
        assertEq(usdt.balanceOf(maintainer), reserves);
    }

    function test_poolTreasuryWiring_onceByDeployer() public {
        assertEq(v.pool.feeTreasury(), address(costs));
        vm.prank(address(dep));
        vm.expectRevert("ReservePool: treasury already set");
        v.pool.initFeeTreasury(address(this));
        IGasTanks tanks = costs.tanks();
        vm.prank(address(dep));
        vm.expectRevert("Costs: not allowed");
        costs.init(address(this), tanks, address(0));
    }

    // ------------------------------------------------------------------- fuzz

    function testFuzz_chargedDeposit_solventAndExact(uint256 amount, uint256 bps) public {
        bps = bound(bps, 0, 9);
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(bps);
        amount = bound(amount, 2, 2 * M);
        uint256 fee = (amount * bps + 9_999) / 10_000;
        _deposit(other, amount);
        assertEq(v.pool.backingOf(other), amount - fee);
        assertEq(v.pool.outstandingOf(other), amount - fee);
        assertEq(usdt.balanceOf(address(v.pool)), v.pool.totalDeposits());
        assertEq(usdt.balanceOf(address(costs)), fee);
        assertEq(costs.funds() + costs.totalGasCredit(), fee);
    }

    /// The desk's sponsored ops must fit the paymaster's call-gas cap (800k on
    /// Celo): `issue` alone, and a charged `deposit`.
    function test_gas_deskOpsFitTheSponsoredCallCap() public {
        _certify(other, member, 2 * M);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _cool();
        vm.prank(other);
        uint256 g = gasleft();
        v.pool.issue(member, M);
        g -= gasleft();
        emit log_named_uint("issue gas", g);
        assertLt(g, 200_000);

        usdt.mint(other, M);
        vm.prank(other);
        usdt.approve(address(v.pool), M);
        _cool();
        vm.prank(other);
        g = gasleft();
        v.pool.deposit(M);
        g -= gasleft();
        emit log_named_uint("charged deposit gas", g);
        assertLt(g, 400_000);

        _cool();
        g = gasleft();
        costs.refill(other);
        g -= gasleft();
        emit log_named_uint("refill gas (mock swap)", g);
    }

    function _cool() internal {
        vm.cool(address(v.pool));
        vm.cool(address(v.sarrafRegistry));
        vm.cool(address(v.iou));
        vm.cool(address(v.guard));
        vm.cool(address(usdt));
        vm.cool(address(v.memberRegistry));
        vm.cool(address(costs));
        vm.cool(address(v.paymaster));
        vm.cool(address(swap));
    }

    // --------------------------------------------- review of c649d06 (PR #124)

    function _proposeAndWait(address next) internal {
        vm.prank(maintainer);
        costs.proposeSwap(next);
        vm.warp(vm.getBlockTimestamp() + 30 days);
    }

    function test_aSwapThatKeepsTheMoneyIsRefused() public {
        vm.prank(maintainer);
        costs.lowerMonthlyCap(0);
        EvilSwap evil = new EvilSwap{value: 100}(usdt, maintainer);
        _proposeAndWait(address(evil));
        for (uint256 i; i < 3; ++i) {
            _deposit(sarraf, 5_000e6);
            vm.expectRevert("Costs: swap below minimum");
            costs.refill(sarraf);
        }
        assertEq(usdt.balanceOf(maintainer), 0);
        assertEq(costs.gasCredit(sarraf), 5e6, "kept, and no more set aside than the target");
    }

    function test_aSwapWithoutCodeNeverBlocksDeposits() public {
        _proposeAndWait(address(0xBEEF));
        _deposit(sarraf, 1_000e6);
        v.paymaster.depositLocked{value: 1}(sarraf); // by anyone
        _deposit(sarraf, 1_000e6);
        assertEq(costs.gasCredit(sarraf), 0, "nothing set aside without a swap");
    }

    function test_aBadPriceReplyNeverBlocksDeposits() public {
        v.paymaster.depositLocked{value: 1 ether}(sarraf);
        address ref = address(costs.priceRef());
        vm.mockCall(ref, abi.encodeWithSelector(IPriceRef.celoToUsdt.selector), hex""); // short
        _deposit(sarraf, 1_000e6);
        vm.mockCall(ref, abi.encodeWithSelector(IPriceRef.celoToUsdt.selector), abi.encode(type(uint256).max));
        _deposit(sarraf, 1_000e6);
        assertEq(costs.gasCredit(sarraf), 0);
        vm.etch(ref, "");
        _deposit(sarraf, 1_000e6);
    }

    function test_freeMembersCannotRaiseTheGasTargetPastTheCeiling() public {
        _certify(sarraf, member, 2 * M);
        vm.startPrank(sarraf);
        for (uint160 i = 1; i <= 1_000; ++i) {
            v.memberRegistry.addMember(address(0x100000 + i));
        }
        vm.stopPrank();
        _deposit(sarraf, 100_000e6); // a 100 USDT charge
        assertEq(costs.gasCredit(sarraf), costs.MAX_TARGET());
    }
}
