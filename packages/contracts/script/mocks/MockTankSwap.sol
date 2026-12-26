// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MockUsdt} from "../../src/MockUsdt.sol";

/// Stand-in for DovizirTankSwap on test chains with no Uniswap (local anvil,
/// Celo Sepolia): a fixed rate, paid from CELO sent to it, mock USDT minted on
/// the way back. TOOLING ONLY: the constructor refuses every other chain.
contract MockTankSwap {
    /// 1 USDT (6 decimals) = 20 CELO.
    uint256 public constant CELO_PER_USDT_UNIT = 20e12;

    MockUsdt public immutable usdt;
    address public immutable paymaster;

    constructor(MockUsdt usdt_, address paymaster_) {
        require(block.chainid == 31337 || block.chainid == 11142220, "MockTankSwap: test chains only");
        usdt = usdt_;
        paymaster = paymaster_;
    }

    receive() external payable {}

    function quoteUsdtToCelo(uint256 usdtIn) public pure returns (uint256) {
        return usdtIn * CELO_PER_USDT_UNIT;
    }

    function quoteCeloToUsdt(uint256 celoIn) public pure returns (uint256) {
        return celoIn / CELO_PER_USDT_UNIT;
    }

    function swap(uint256 usdtIn, uint256 minOut, address recipient) public returns (uint256 out) {
        out = quoteUsdtToCelo(usdtIn);
        require(out >= minOut, "MockTankSwap: below minimum");
        usdt.transferFrom(msg.sender, address(this), usdtIn);
        (bool ok,) = recipient.call{value: out}("");
        require(ok, "MockTankSwap: send failed");
    }

    function topUp(uint256 usdtIn, uint256 minOut, address sarraf) external returns (uint256 out) {
        out = quoteUsdtToCelo(usdtIn);
        require(out >= minOut, "MockTankSwap: below minimum");
        usdt.transferFrom(msg.sender, address(this), usdtIn);
        (bool ok,) = paymaster.call{value: out}(abi.encodeWithSignature("depositFor(address)", sarraf));
        require(ok, "MockTankSwap: deposit failed");
    }

    function sellCelo(uint256 minOut, address to) external returns (uint256 out) {
        out = quoteCeloToUsdt(address(this).balance);
        require(out >= minOut, "MockTankSwap: below minimum");
        usdt.mint(to, out);
    }
}
