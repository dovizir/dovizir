// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "../Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../../script/DeployV1.s.sol";
import {MockUsdt} from "../../src/MockUsdt.sol";

interface IUsdtT {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

/// Deploys the v1 stack exactly as DeployV1 does. With FORK_RPC set to a Celo
/// mainnet RPC it runs on a fork against REAL Tether USDT; otherwise on a mock.
///   forge test --match-path 'test/redteam/*'
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org FORK_BLOCK=<n> forge test --match-path 'test/redteam/*'
abstract contract RedTeamBase is Test {
    address internal constant TETHER = 0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e;

    DeployV1.V1 internal v;
    IUsdtT internal usdt;
    address internal maintainer = makeAddr("rt.maintainer");
    bool internal forked;

    function _deployStack() internal {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length != 0) {
            uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
            if (b == 0) vm.createSelectFork(rpc);
            else vm.createSelectFork(rpc, b);
            require(block.chainid == 42220, "redteam: Celo mainnet only");
            usdt = IUsdtT(TETHER);
            forked = true;
        } else {
            usdt = IUsdtT(address(new MockUsdt()));
        }
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        // Deposit amounts here are exact: no charge (IssuanceFee.t.sol tests it).
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0);
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function _fund(address who, uint256 amount) internal {
        if (forked) deal(TETHER, who, usdt.balanceOf(who) + amount);
        else MockUsdt(address(usdt)).mint(who, amount);
    }

    function _deposit(address who, uint256 amount) internal {
        _fund(who, amount);
        vm.startPrank(who);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function _certify(address who, uint256 amount) internal {
        _deposit(who, amount);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(who);
        Business.evaluate(v.sarrafRegistry);
        assertTrue(v.sarrafRegistry.isCertified(who), "certify");
    }

    function _issueTo(address sarraf, address member, uint256 amount) internal {
        vm.startPrank(sarraf);
        if (v.memberRegistry.sarrafOf(member) == address(0)) v.memberRegistry.addMember(member);
        v.pool.issue(member, amount);
        vm.stopPrank();
    }

    function _tid(address sarraf) internal pure returns (uint256) {
        return uint256(uint160(sarraf));
    }
}
