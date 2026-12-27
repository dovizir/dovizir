// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

/// Stand-in for TwapPriceRef on test chains: MockTankSwap's fixed rate
/// (1 USDT = 20 CELO). TOOLING ONLY: the constructor refuses every other chain.
contract MockPriceRef {
    uint256 public constant CELO_PER_USDT_UNIT = 20e12;

    constructor() {
        require(block.chainid == 31337 || block.chainid == 11142220, "MockPriceRef: test chains only");
    }

    function minCelo(uint256 usdtAmount) external pure returns (uint256) {
        return usdtAmount * CELO_PER_USDT_UNIT;
    }

    function celoToUsdt(uint256 celoAmount) external pure returns (uint256) {
        return celoAmount / CELO_PER_USDT_UNIT;
    }
}
