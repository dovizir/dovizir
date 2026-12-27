// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {IPriceRef} from "../src/CostTreasury.sol";
import {DovizirTankSwap} from "../src/DovizirTankSwap.sol";

interface IUsdtC {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/// The deposit charge's gas share on a fork of Celo mainnet (real Tether USDT,
/// real Uniswap v3 pool and its price history):
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org \
///     forge test --celo --match-path test/CostTreasury.fork.t.sol -vv
contract CostTreasuryForkTest is Test {
    IUsdtC constant USDT = IUsdtC(0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e);
    address constant MESH = 0xf10E161027410128E63E75D0200Fb6d34b2db243;

    bool internal forked;
    DeployV1.V1 internal v;
    address internal sarraf = makeAddr("sarraf-desk");

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forked = true;
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(dep), makeAddr("maintainer"), address(USDT));
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
    }

    function _usdt(address to, uint256 amount) internal {
        vm.prank(MESH);
        USDT.transfer(to, amount);
    }

    function _deposit(uint256 amount) internal {
        _usdt(sarraf, amount);
        vm.startPrank(sarraf);
        USDT.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    function test_refillBuysLockedCeloOnTheRealPool() public {
        if (!forked) return;
        _deposit(10_000e6); // 10 USDT charge, 5 set aside
        assertEq(v.costs.gasCredit(sarraf), 5e6);
        uint256 quote = DovizirTankSwap(payable(v.tankSwap)).quoteUsdtToCelo(5e6);
        uint256 g = gasleft();
        v.costs.refill(sarraf);
        emit log_named_uint("refill gas", g - gasleft());
        assertGe(v.paymaster.lockedOf(sarraf), quote * 97 / 100);
        assertEq(v.paymaster.withdrawable(sarraf), 0);
        assertEq(USDT.balanceOf(address(v.costs)), 5e6, "the rest stays for costs");
        // Priced with the real quote: the tank now counts as full.
        _deposit(1_000e6);
        assertLt(v.costs.gasCredit(sarraf), 500_000);
    }

    /// Someone pushes the price inside the block: the refill refuses and keeps
    /// the money for later; deposits are unaffected.
    function test_refillRefusesAPushedPrice() public {
        if (!forked) return;
        _deposit(10_000e6);
        DovizirTankSwap swapper = DovizirTankSwap(payable(v.tankSwap));
        address whale = makeAddr("whale");
        uint256 bite = USDT.balanceOf(MESH) / 2;
        _usdt(whale, bite);
        vm.startPrank(whale);
        USDT.approve(address(swapper), bite);
        swapper.swap(bite, 0, whale);
        vm.stopPrank();
        vm.expectRevert(bytes("Too little received")); // the router, on our minimum
        v.costs.refill(sarraf);
        assertEq(v.costs.gasCredit(sarraf), 5e6);
        _deposit(100e6);
    }

    /// The immutable reference agrees with the pool it averages.
    function test_priceRefMatchesTheSpotQuote() public {
        if (!forked) return;
        DovizirTankSwap swapper = DovizirTankSwap(payable(v.tankSwap));
        IPriceRef ref = v.costs.priceRef();
        uint256 spot = swapper.quoteUsdtToCelo(100e6);
        assertApproxEqRel(ref.minCelo(100e6), spot * 97 / 100, 0.02e18);
        assertApproxEqRel(ref.celoToUsdt(spot), 100e6, 0.02e18);
    }
}
