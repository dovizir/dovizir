// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IPoolOracle {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
}

/// @title TwapPriceRef — the price the CostTreasury judges every swap against
/// @notice The Uniswap v3 pool's 30-minute average USDT/CELO price. No owner,
/// no state, nothing replaceable: the treasury's swap can be changed, this
/// cannot, so a swap that keeps the USDT and sends back less is refused.
contract TwapPriceRef {
    uint32 public constant WINDOW = 30 minutes;
    /// The least a swap must send back, in percent of the average price.
    uint256 public constant MIN_PERCENT = 97;
    int256 internal constant MAX_TICK = 500_000;

    IPoolOracle public immutable pool;
    bool internal immutable celoIsToken0;

    constructor(IPoolOracle pool_, address usdt, address celo) {
        bool first = pool_.token0() == celo;
        require(
            first ? pool_.token1() == usdt : pool_.token0() == usdt && pool_.token1() == celo,
            "PriceRef: wrong pool"
        );
        pool = pool_;
        celoIsToken0 = first;
    }

    /// The least CELO (wei) acceptable for `usdtAmount` (6 decimals).
    function minCelo(uint256 usdtAmount) external view returns (uint256) {
        (int256 t, uint256 p) = _price();
        uint256 celo = t >= 0 ? (usdtAmount * p) >> 64 : (usdtAmount << 64) / p;
        return celo * MIN_PERCENT / 100;
    }

    /// What `celoAmount` is worth in USDT at the average price.
    function celoToUsdt(uint256 celoAmount) external view returns (uint256) {
        (int256 t, uint256 p) = _price();
        return t >= 0 ? (celoAmount << 64) / p : (celoAmount * p) >> 64;
    }

    /// CELO units per USDT unit is 1.0001^t; `p` is 1.0001^|t| in Q64.64.
    function _price() internal view returns (int256 t, uint256 p) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = WINDOW;
        (int56[] memory ticks,) = pool.observe(ago);
        t = int256(ticks[1] - ticks[0]) / int256(uint256(WINDOW));
        if (celoIsToken0) t = -t;
        require(t >= -MAX_TICK && t <= MAX_TICK, "PriceRef: price out of range");
        uint256 n = uint256(t >= 0 ? t : -t);
        uint256 base = (uint256(10_001) << 64) / 10_000;
        p = uint256(1) << 64;
        while (n != 0) {
            if (n & 1 != 0) p = (p * base) >> 64;
            n >>= 1;
            if (n != 0) base = (base * base) >> 64;
        }
    }
}
