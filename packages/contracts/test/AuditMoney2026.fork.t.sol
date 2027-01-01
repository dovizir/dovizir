// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";

interface ITether {
    function decimals() external view returns (uint8);
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function owner() external view returns (address);
    function isBlocked(address) external view returns (bool);
    function addToBlockedList(address) external;
}

/// FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-path 'test/AuditMoney2026.fork.t.sol'
/// 2026-12-25 audit (money lens) against REAL Tether USDT on Celo mainnet:
/// decimals, no transfer fee, and how Tether's blocklist affects redeem liveness.
contract AuditMoney2026ForkTest is Test {
    ITether constant USDT = ITether(0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e);

    bool forked;
    DeployV1 dep;
    DeployV1.V1 v;
    address maintainer = makeAddr("maintainer");
    address sarraf = makeAddr("sarraf");
    address member = makeAddr("member");
    uint256 tid;

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc); else vm.createSelectFork(rpc, b);
        if (block.chainid != 42220) return; // Celo mainnet only
        forked = true;
        dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(USDT));
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0); // amounts here are exact (CostTreasury.fork.t.sol tests the charge)
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        tid = uint256(uint160(sarraf));

        deal(address(USDT), sarraf, 100_000e6);
        vm.startPrank(sarraf);
        USDT.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        vm.startPrank(sarraf);
        Business.evaluate(v.sarrafRegistry);
        v.memberRegistry.addMember(member);
        v.pool.issue(member, 2_000e6);
        vm.stopPrank();
    }

    function _block(address who) internal {
        vm.prank(USDT.owner());
        USDT.addToBlockedList(who);
        assertTrue(USDT.isBlocked(who));
    }

    function test_fork_realTether_sixDecimals_noTransferFee() public {
        if (!forked) return;
        assertEq(USDT.decimals(), 6);
        assertEq(USDT.balanceOf(address(v.pool)), 100_000e6, "pool received exactly the deposit");
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
        assertEq(USDT.balanceOf(member), 2_000e6 - 4e6, "net payout exact");
        assertEq(v.costs.totalRedeemFees(), 4e6, "fee booked");
        assertEq(USDT.balanceOf(address(v.pool)), 98_000e6, "pool solvent");
    }

    /// A Tether-blocked holder can still be paid (Tether blocks the SENDER only),
    /// so the blocklist never jams another holder's redemption.
    function test_fork_blockedHolder_redeemStillPays() public {
        if (!forked) return;
        _block(member);
        vm.prank(member);
        v.pool.redeem(sarraf, 1_000e6);
        assertEq(USDT.balanceOf(member), 1_000e6 - 2e6);
    }

    /// A blocked sarraf cannot add backing, but its holders still redeem.
    function test_fork_blockedSarraf_holdersStillRedeem() public {
        if (!forked) return;
        _block(sarraf);
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
        assertEq(USDT.balanceOf(member), 2_000e6 - 4e6);
    }

    /// A blocked CostTreasury does not stop redemptions (it only receives),
    /// but its own payouts would freeze.
    function test_fork_blockedFund_redeemStillWorks() public {
        if (!forked) return;
        _block(address(v.costs));
        uint256 before = USDT.balanceOf(address(v.costs));
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
        assertEq(USDT.balanceOf(address(v.costs)) - before, 4e6);
    }

    /// KNOWN, inherent: if Tether blocks the ReservePool itself, every
    /// redemption reverts (and Tether can destroy the blocked balance).
    function test_fork_blockedPool_freezesRedeem_inherent() public {
        if (!forked) return;
        _block(address(v.pool));
        vm.prank(member);
        vm.expectRevert();
        v.pool.redeem(sarraf, 2_000e6);
    }
}
