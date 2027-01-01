// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {ArmBase} from "./ArmBase.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";

/// v1 mainnet guard rails (mvp-v1-scope): real USDT on unaudited contracts is
/// bounded by caps, and an emergency pause buys reaction time — but the pause
/// itself is bounded, so "nobody can hold your money hostage" stays true.
contract ProtocolGuardTest is ArmBase {
    ProtocolGuard internal guard;
    address internal maintainer = makeAddr("maintainer");
    address internal shop = makeAddr("shop");

    uint256 constant WALLET_CAP = 2_000e6;
    uint256 constant SARRAF_CAP = 10_000_000e6;

    function setUp() public override {
        super.setUp();
        guard = new ProtocolGuard(maintainer, sarrafRegistry, WALLET_CAP, SARRAF_CAP);
        iou.initGuard(address(guard));
        pool.initGuard(address(guard));
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maintainer);
        guard.lowerIssuanceFee(0);
        _certify(sarrafA); // deposits 100k backing
        _deposit(sarrafA, 400_000e6); // plenty of backing; caps, not backing, bind
        _addMember(sarrafA, memberA1);
        _addMember(sarrafA, memberA2);
        _addMember(sarrafA, shop);
    }

    // ------------------------------------------------------------- wiring

    function test_guard_isWiredOnce_byDeployerOnly() public {
        vm.expectRevert(bytes("IouToken: guard already set"));
        iou.initGuard(address(guard));
        vm.expectRevert(bytes("ReservePool: guard already set"));
        pool.initGuard(address(guard));
    }

    function test_initGuard_onlyDeployer() public {
        // fresh token so the guard slot is empty
        vm.prank(attacker);
        (bool ok,) = address(iou).call(abi.encodeWithSignature("initGuard(address)", address(guard)));
        assertFalse(ok, "non-deployer cannot wire a guard");
    }

    // ---------------------------------------------------------- wallet cap

    function test_issue_upToWalletCap_ok_aboveReverts() public {
        _issueBacked(sarrafA, memberA1, WALLET_CAP);
        assertEq(iou.balanceOf(memberA1, _id(sarrafA)), WALLET_CAP);
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Guard: wallet cap"));
        pool.issue(memberA1, 1);
    }

    function test_transfer_intoFullWallet_reverts() public {
        _issueBacked(sarrafA, memberA1, WALLET_CAP);
        _issueBacked(sarrafA, memberA2, 1e6);
        vm.prank(memberA2);
        vm.expectRevert(bytes("Guard: wallet cap"));
        iou.safeTransferFrom(memberA2, memberA1, _id(sarrafA), 1e6, "");
    }

    function test_batchTransfer_respectsWalletCap() public {
        _issueBacked(sarrafA, memberA1, WALLET_CAP);
        _issueBacked(sarrafA, memberA2, 1e6);
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amts = new uint256[](1);
        ids[0] = _id(sarrafA);
        amts[0] = 1e6;
        vm.prank(memberA2);
        vm.expectRevert(bytes("Guard: wallet cap"));
        iou.safeBatchTransferFrom(memberA2, memberA1, ids, amts, "");
    }

    /// The cap counts a wallet's balance across EVERY tranche, else holding
    /// two sarrafs' hawala would double it.
    function test_walletCap_isAcrossTranches() public {
        // floor = totalDeposits/5: B needs a fifth of all backing to certify
        _deposit(sarrafB, 200_000e6);
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(sarrafB);
        Business.evaluate(sarrafRegistry);
        assertTrue(sarrafRegistry.isCertified(sarrafB), "B certified");
        address m = makeAddr("dual");
        _addMember(sarrafA, m);
        _issueBacked(sarrafA, m, WALLET_CAP);
        _addMember(sarrafB, recipient1);
        _issueBacked(sarrafB, recipient1, 1e6);
        vm.prank(recipient1);
        vm.expectRevert(bytes("Guard: wallet cap"));
        iou.safeTransferFrom(recipient1, m, _id(sarrafB), 1e6, "");
    }

    function test_walletOverride_letsAShopHoldMore() public {
        vm.prank(maintainer);
        guard.setWalletCap(shop, 20_000e6);
        _issueBacked(sarrafA, shop, 15_000e6);
        assertEq(iou.balanceOf(shop, _id(sarrafA)), 15_000e6);
    }

    function test_certifiedSarraf_isExemptFromWalletCap() public {
        // holds far more than the cap, and still takes returned hawala
        _issueBacked(sarrafA, memberA1, WALLET_CAP);
        uint256 held = iou.balanceOf(sarrafA, _id(sarrafA));
        vm.prank(memberA1);
        iou.safeTransferFrom(memberA1, sarrafA, _id(sarrafA), WALLET_CAP, "");
        assertEq(iou.balanceOf(sarrafA, _id(sarrafA)), held + WALLET_CAP);
    }

    /// Sending OUT of an over-cap wallet (cap lowered later) always works —
    /// a cap blocks inflow, it never traps funds.
    function test_overCapWallet_canAlwaysSendOutAndRedeem() public {
        _issueBacked(sarrafA, memberA1, WALLET_CAP);
        vm.prank(maintainer);
        guard.setDefaultWalletCap(500e6);
        vm.prank(memberA1);
        iou.safeTransferFrom(memberA1, memberA2, _id(sarrafA), 100e6, "");
        vm.prank(memberA1);
        pool.redeem(sarrafA, 100e6);
        assertEq(iou.balanceOf(memberA1, _id(sarrafA)), WALLET_CAP - 200e6);
    }

    // ---------------------------------------------------------- sarraf cap

    /// The sarraf cap binds where hawala is created (deposit); handing out
    /// what the sarraf already holds is not stopped by it.
    function test_sarrafIssuanceCap() public {
        uint256 supply = pool.outstandingOf(sarrafA);
        vm.prank(maintainer);
        guard.setDefaultSarrafCap(supply + 1e6);
        _deposit(sarrafA, 1e6); // fills it exactly
        usdt.mint(sarrafA, 1);
        vm.startPrank(sarrafA);
        usdt.approve(address(pool), 1);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        pool.deposit(1);
        pool.issue(memberA1, 1_000e6);
        vm.stopPrank();
    }

    function test_sarrafCap_override() public {
        vm.prank(maintainer);
        guard.setSarrafCap(sarrafA, 10e6); // below what it already has
        usdt.mint(sarrafA, 1);
        vm.startPrank(sarrafA);
        usdt.approve(address(pool), 1);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        pool.deposit(1);
        pool.issue(memberA1, 11e6); // already-minted hawala still moves
        vm.stopPrank();
    }

    // --------------------------------------------------------- admin auth

    function test_onlyMaintainer_setsCapsAndPauses() public {
        vm.startPrank(attacker);
        vm.expectRevert(bytes("Guard: not maintainer"));
        guard.setDefaultWalletCap(1);
        vm.expectRevert(bytes("Guard: not maintainer"));
        guard.setDefaultSarrafCap(1);
        vm.expectRevert(bytes("Guard: not maintainer"));
        guard.setWalletCap(attacker, type(uint256).max);
        vm.expectRevert(bytes("Guard: not maintainer"));
        guard.setSarrafCap(attacker, type(uint256).max);
        vm.expectRevert(bytes("Guard: not maintainer"));
        guard.pause();
        vm.stopPrank();
    }

    // -------------------------------------------------------------- pause

    function test_pause_blocksTransferIssueAndRedeem() public {
        _issueBacked(sarrafA, memberA1, 1_000e6);
        vm.prank(maintainer);
        guard.pause();

        vm.prank(memberA1);
        vm.expectRevert(bytes("Guard: paused"));
        iou.safeTransferFrom(memberA1, memberA2, _id(sarrafA), 1e6, "");

        vm.prank(sarrafA);
        vm.expectRevert(bytes("Guard: paused"));
        pool.issue(memberA1, 1e6);

        vm.prank(memberA1);
        vm.expectRevert(bytes("Guard: paused"));
        pool.redeem(sarrafA, 1e6);
    }

    function test_pause_expiresOnItsOwn_after72h() public {
        _issueBacked(sarrafA, memberA1, 1_000e6);
        vm.prank(maintainer);
        guard.pause();
        vm.warp(vm.getBlockTimestamp() + 72 hours + 1);
        assertFalse(guard.paused(), "a pause cannot outlive its bound");
        vm.prank(memberA1);
        pool.redeem(sarrafA, 1e6); // works again with no maintainer action
    }

    function test_pause_cannotBeChainedIntoAFreeze() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(maintainer);
        guard.pause();
        uint256 end = t0 + 72 hours;
        assertEq(guard.pausedUntil(), end);

        vm.warp(end + 1);
        assertFalse(guard.paused());
        vm.prank(maintainer);
        vm.expectRevert(bytes("Guard: cooldown"));
        guard.pause();

        // cooldown of 7 days counted from the pause's END
        vm.warp(end + 7 days - 1);
        vm.prank(maintainer);
        vm.expectRevert(bytes("Guard: cooldown"));
        guard.pause();

        vm.warp(end + 7 days);
        vm.prank(maintainer);
        guard.pause();
        assertTrue(guard.paused());
    }

    function test_unpause_early_startsCooldownFromThen() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(maintainer);
        guard.pause();
        vm.warp(t0 + 1 hours);
        vm.prank(maintainer);
        guard.unpause();
        assertFalse(guard.paused());
        vm.prank(maintainer);
        vm.expectRevert(bytes("Guard: cooldown"));
        guard.pause();
        vm.warp(t0 + 1 hours + 7 days);
        vm.prank(maintainer);
        guard.pause();
        assertTrue(guard.paused());
    }

    function test_pause_whilePaused_doesNotExtend() public {
        vm.prank(maintainer);
        guard.pause();
        vm.warp(vm.getBlockTimestamp() + 70 hours);
        vm.prank(maintainer);
        vm.expectRevert(bytes("Guard: already paused"));
        guard.pause();
    }

    /// Fuzz: whatever the maintainer does, no address is ever frozen for more
    /// than 72h out of any (72h + 7d) window.
    function testFuzz_pausedFraction_isBounded(uint32[6] memory gaps) public {
        uint256 pausedSeconds;
        uint256 start = vm.getBlockTimestamp();
        for (uint256 i; i < gaps.length; ++i) {
            vm.prank(maintainer);
            try guard.pause() {} catch {}
            uint256 step = uint256(gaps[i]) % (10 days);
            // sample paused-ness hourly across the gap
            for (uint256 t; t < step; t += 1 hours) {
                if (guard.paused()) pausedSeconds += 1 hours;
                vm.warp(vm.getBlockTimestamp() + 1 hours);
            }
        }
        uint256 elapsed = vm.getBlockTimestamp() - start;
        assertGt(elapsed, 0, "fuzz actually advanced time");
        uint256 windows = elapsed / (72 hours + 7 days) + 1;
        assertLe(pausedSeconds, windows * 72 hours + 1 hours, "pause is bounded");
    }

    // ------------------------------------------------- total-balance ledger

    /// The wallet cap is only as good as totalBalanceOf: it must equal the sum
    /// of the wallet's tranche balances after any mix of issue / transfer /
    /// batch transfer / redeem across two sarrafs.
    function testFuzz_totalBalance_equalsSumOfTranches(uint256 seed) public {
        vm.prank(maintainer);
        guard.setDefaultWalletCap(type(uint256).max); // isolate the ledger
        _deposit(sarrafB, 200_000e6);
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(sarrafB);
        Business.evaluate(sarrafRegistry);
        _addMember(sarrafB, recipient1);

        address[3] memory who = [memberA1, memberA2, recipient1];
        _issueBacked(sarrafA, memberA1, 5_000e6);
        _issueBacked(sarrafA, memberA2, 5_000e6);
        _issueBacked(sarrafB, recipient1, 5_000e6);

        for (uint256 i; i < 24; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address from = who[r % 3];
            address to = who[(r >> 8) % 3];
            uint256 id = (r >> 16) % 2 == 0 ? _id(sarrafA) : _id(sarrafB);
            uint256 bal = iou.balanceOf(from, id);
            if (bal == 0) continue;
            uint256 amt = 1 + ((r >> 24) % bal);
            uint256 op = (r >> 64) % 3;
            vm.startPrank(from);
            if (op == 0) {
                iou.safeTransferFrom(from, to, id, amt, "");
            } else if (op == 1) {
                uint256[] memory ids = new uint256[](1);
                uint256[] memory amts = new uint256[](1);
                ids[0] = id;
                amts[0] = amt;
                iou.safeBatchTransferFrom(from, to, ids, amts, "");
            } else {
                pool.redeem(address(uint160(id)), amt);
            }
            vm.stopPrank();
        }
        for (uint256 k; k < 3; ++k) {
            assertEq(
                iou.totalBalanceOf(who[k]),
                iou.balanceOf(who[k], _id(sarrafA)) + iou.balanceOf(who[k], _id(sarrafB)),
                "total == sum of tranches"
            );
        }
    }
}
