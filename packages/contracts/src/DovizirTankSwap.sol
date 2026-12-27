// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IERC20Swap {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Uniswap v3 SwapRouter02 (no deadline in the params).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IUniswapV3PoolPrice {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
}

interface ITankDeposit {
    function depositFor(address sarraf) external payable;
}

/// @title DovizirTankSwap — Celo USDT ⇄ CELO for the paymaster's tanks
/// @notice Holds nothing between transactions, has no owner and no state: to
/// move to another pool, deploy another one and point the paymaster at it.
/// CELO is both Celo's native coin and an ERC-20 over the same balance, so a
/// swap's CELO output arrives as native balance with no unwrapping.
contract DovizirTankSwap {
    IERC20Swap public immutable usdt;
    IERC20Swap public immutable celo;
    ISwapRouter02 public immutable router;
    IUniswapV3PoolPrice public immutable pool;
    uint24 public immutable poolFee;
    ITankDeposit public immutable paymaster;
    bool internal immutable celoIsToken0;
    uint32 public constant TWAP_WINDOW = 30 minutes;
    int56 public constant MAX_TICK_OFF = 200; // about 2%

    constructor(IERC20Swap usdt_, IERC20Swap celo_, ISwapRouter02 router_, IUniswapV3PoolPrice pool_, ITankDeposit paymaster_) {
        usdt = usdt_;
        celo = celo_;
        router = router_;
        pool = pool_;
        paymaster = paymaster_;
        poolFee = pool_.fee();
        bool first = pool_.token0() == address(celo_);
        celoIsToken0 = first;
        require(
            first ? pool_.token1() == address(usdt_) : pool_.token0() == address(usdt_) && pool_.token1() == address(celo_),
            "TankSwap: wrong pool"
        );
    }

    /// Swap the caller's USDT; at least `minOut` CELO goes to `recipient`.
    function swap(uint256 usdtIn, uint256 minOut, address recipient) public returns (uint256) {
        require(usdt.transferFrom(msg.sender, address(this), usdtIn), "TankSwap: transfer failed");
        return _swap(usdt, celo, usdtIn, minOut, recipient);
    }

    /// Swap the caller's USDT into `sarraf`'s tank.
    function topUp(uint256 usdtIn, uint256 minOut, address sarraf) external returns (uint256 out) {
        out = swap(usdtIn, minOut, address(this));
        paymaster.depositFor{value: out}(sarraf);
    }

    /// Sell all the CELO held here for USDT. A desk uses it in one atomic batch
    /// after withdrawing its tank to this contract.
    function sellCelo(uint256 minOut, address to) external returns (uint256) {
        return _swap(celo, usdt, celo.balanceOf(address(this)), minOut, to);
    }

    /// Takes a tank withdrawal on its way to {sellCelo}.
    receive() external payable {}

    /// The least CELO to accept for `usdtIn` when nobody signs a minimum (the
    /// treasury's refill): 97% of spot, and only while spot is within about 2%
    /// of its 30-minute average, so a price pushed within a block is refused.
    function minUsdtToCelo(uint256 usdtIn) external view returns (uint256) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = TWAP_WINDOW;
        (int56[] memory ticks,) = pool.observe(ago);
        int56 mean = (ticks[1] - ticks[0]) / int56(uint56(TWAP_WINDOW));
        (, int24 tick) = _sqrtPrice();
        int56 off = int56(tick) - mean;
        require(off <= MAX_TICK_OFF && off >= -MAX_TICK_OFF, "TankSwap: price moving");
        return quoteUsdtToCelo(usdtIn) * 97 / 100;
    }

    /// The pool's spot value, for display and for choosing a minimum.
    function quoteUsdtToCelo(uint256 usdtIn) public view returns (uint256) {
        (uint256 p,) = _sqrtPrice();
        return celoIsToken0 ? ((usdtIn << 96) / p << 96) / p : ((usdtIn * p) >> 96) * p >> 96;
    }

    function quoteCeloToUsdt(uint256 celoIn) external view returns (uint256) {
        (uint256 p,) = _sqrtPrice();
        return celoIsToken0 ? ((celoIn * p) >> 96) * p >> 96 : ((celoIn << 96) / p << 96) / p;
    }

    function _sqrtPrice() internal view returns (uint256, int24) {
        (uint160 p, int24 tick,,,,,) = pool.slot0();
        return (p, tick);
    }

    function _swap(IERC20Swap tokenIn, IERC20Swap tokenOut, uint256 amountIn, uint256 minOut, address recipient)
        internal
        returns (uint256)
    {
        require(tokenIn.approve(address(router), amountIn), "TankSwap: approve failed");
        return router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams(
                address(tokenIn), address(tokenOut), poolFee, recipient, amountIn, minOut, 0
            )
        );
    }

    /// The pool quote's native transfer path never calls this; refuse stray CELO.
}
