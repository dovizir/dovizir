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
    /// The coin this mock has to sell (put in with {stock}). {sellCelo} buys
    /// only what arrived ON TOP of it: without this a desk's "take it all back"
    /// sold the whole stock and was paid for it.
    uint256 public stocked;

    constructor(MockUsdt usdt_, address paymaster_) {
        require(block.chainid == 31337 || block.chainid == 11142220, "MockTankSwap: test chains only");
        usdt = usdt_;
        paymaster = paymaster_;
    }

    receive() external payable {}

    function stock() external payable {
        stocked += msg.value;
    }

    function _sold(uint256 out) internal {
        stocked = stocked > out ? stocked - out : 0;
    }

    function quoteUsdtToCelo(uint256 usdtIn) public pure returns (uint256) {
        return usdtIn * CELO_PER_USDT_UNIT;
    }

    function quoteCeloToUsdt(uint256 celoIn) public pure returns (uint256) {
        return celoIn / CELO_PER_USDT_UNIT;
    }

    /// Fixed rate: nothing to guard against.
    function minUsdtToCelo(uint256 usdtIn) external pure returns (uint256) {
        return quoteUsdtToCelo(usdtIn);
    }

    function swap(uint256 usdtIn, uint256 minOut, address recipient) public returns (uint256 out) {
        out = quoteUsdtToCelo(usdtIn);
        require(out >= minOut, "MockTankSwap: below minimum");
        usdt.transferFrom(msg.sender, address(this), usdtIn);
        (bool ok,) = recipient.call{value: out}("");
        require(ok, "MockTankSwap: send failed");
        _sold(out);
    }

    function topUp(uint256 usdtIn, uint256 minOut, address sarraf) external returns (uint256 out) {
        out = quoteUsdtToCelo(usdtIn);
        require(out >= minOut, "MockTankSwap: below minimum");
        usdt.transferFrom(msg.sender, address(this), usdtIn);
        (bool ok,) = paymaster.call{value: out}(abi.encodeWithSignature("depositFor(address)", sarraf));
        require(ok, "MockTankSwap: deposit failed");
        _sold(out);
    }

    function sellCelo(uint256 minOut, address to) external returns (uint256 out) {
        out = quoteCeloToUsdt(address(this).balance - stocked);
        require(out >= minOut, "MockTankSwap: below minimum");
        stocked = address(this).balance;
        usdt.mint(to, out);
    }
}
