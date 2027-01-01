// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {CostTreasury} from "../src/CostTreasury.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";

/// Voting on cost claims is off at deploy and switched on once, for good.
contract CostVotingSwitchTest is Test {
    bytes32 internal constant DOC = keccak256("invoice.pdf");

    DeployV1.V1 internal v;
    CostTreasury internal costs;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal a = makeAddr("sarrafA");

    event VotingEnabled();

    function setUp() public {
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        costs = v.costs;
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        usdt.mint(a, 10_000e6);
        vm.startPrank(a);
        usdt.approve(address(v.pool), 10_000e6);
        v.pool.deposit(10_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 8 days);
        vm.prank(a);
        Business.evaluate(v.sarrafRegistry);
        usdt.mint(address(costs), 50_000e6);
    }

    function _file(uint256 amount) internal returns (uint256 id) {
        vm.prank(maintainer);
        id = costs.fileClaim(amount, DOC, "https://dovizir.example/invoice.pdf", "servers");
    }

    function test_offAtDeploy_claimsArePublicWaitSevenDaysAndCannotBeRejected() public {
        assertFalse(costs.votingEnabled());
        uint256 id = _file(15_000e6);
        assertFalse(costs.claimAt(id).votable);
        assertEq(costs.claimAt(id).docHash, DOC);
        vm.prank(a);
        vm.expectRevert("Costs: no vote on this claim");
        costs.voteNo(id);
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 0, "still waits the week");
        vm.warp(vm.getBlockTimestamp() + 1);
        assertFalse(costs.isRejected(id));
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 15_000e6);
    }

    function test_onlyTheMaintainerSwitchesItOn_once() public {
        vm.expectRevert("Costs: not maintainer");
        costs.enableVoting();
        vm.prank(address(this));
        vm.expectRevert("Costs: not maintainer");
        costs.enableVoting();
        vm.expectEmit(address(costs));
        emit VotingEnabled();
        vm.prank(maintainer);
        costs.enableVoting();
        assertTrue(costs.votingEnabled());
        vm.prank(maintainer);
        vm.expectRevert("Costs: voting already on");
        costs.enableVoting();
    }

    function test_appliesOnlyToClaimsFiledAfterTheSwitch() public {
        uint256 before = _file(1e6);
        vm.prank(maintainer);
        costs.enableVoting();
        uint256 afterwards = _file(2e6);
        vm.prank(a);
        vm.expectRevert("Costs: no vote on this claim");
        costs.voteNo(before);
        vm.prank(a);
        costs.voteNo(afterwards);
        assertFalse(costs.isRejected(before));
        assertTrue(costs.isRejected(afterwards), "all the backing says no");
        vm.warp(vm.getBlockTimestamp() + 7 days);
        costs.payClaims();
        assertEq(usdt.balanceOf(maintainer), 1e6);
    }
}
