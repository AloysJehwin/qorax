// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title QoreAMM
/// @notice A constant-product pool (x * y = k) for one pair, with a 0.3% swap fee that stays
/// in the pool for liquidity providers. The pool itself is the LP token.
///
/// token0 is the BASE asset and token1 the QUOTE asset: prices are "token1 per token0",
/// scaled by 1e8 like QoreOracle's (for qETH/qUSD, USD per ETH). Both demo tokens have 18
/// decimals, so reserves compare directly.
///
/// Built for liquidity monitoring: every change emits Sync with the new reserves and spot
/// price, every swap emits Swap with the reserves after it, and the views give the reserves,
/// the spot price and the depth (what a given size gets and how far it moves the price).
contract QoreAMM is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 30;
    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_SCALE = 1e8;
    /// Locked forever on the first deposit, so the LP supply never returns to zero.
    uint256 public constant MINIMUM_LIQUIDITY = 1_000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IERC20 public immutable token0;
    IERC20 public immutable token1;

    uint256 public reserve0;
    uint256 public reserve1;
    uint64 public lastUpdated;
    uint256 public swapCount;

    event Mint(address indexed sender, address indexed to, uint256 amount0, uint256 amount1, uint256 liquidity);
    event Burn(address indexed sender, address indexed to, uint256 amount0, uint256 amount1, uint256 liquidity);
    event Swap(
        address indexed sender,
        address indexed to,
        bool zeroForOne,
        uint256 amountIn,
        uint256 amountOut,
        uint256 reserve0,
        uint256 reserve1,
        uint256 spotPrice
    );
    event Sync(uint256 reserve0, uint256 reserve1, uint256 spotPrice);

    error SameToken();
    error ZeroAmount();
    error NoLiquidity();
    error InsufficientLiquidityMinted();
    error InsufficientAmount(uint256 amount, uint256 minimum);
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error BadImpact(uint256 impactBps);

    constructor(IERC20 token0_, IERC20 token1_, string memory lpName, string memory lpSymbol) ERC20(lpName, lpSymbol) {
        if (address(token0_) == address(token1_)) revert SameToken();
        token0 = token0_;
        token1 = token1_;
    }

    // ------------------------------------------------------------------ liquidity

    /// @notice Add liquidity at the pool's current ratio (any ratio for the first deposit).
    /// Pulls the amounts actually used from the caller (approve both tokens first).
    function addLiquidity(uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address to)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1, uint256 liquidity)
    {
        if (amount0Desired == 0 || amount1Desired == 0) revert ZeroAmount();
        uint256 supply = totalSupply();
        if (supply == 0) {
            (amount0, amount1) = (amount0Desired, amount1Desired);
            liquidity = Math.sqrt(amount0 * amount1);
            if (liquidity <= MINIMUM_LIQUIDITY) revert InsufficientLiquidityMinted();
            liquidity -= MINIMUM_LIQUIDITY;
            _mint(DEAD, MINIMUM_LIQUIDITY);
        } else {
            uint256 amount1Optimal = (amount0Desired * reserve1) / reserve0;
            if (amount1Optimal <= amount1Desired) {
                if (amount1Optimal < amount1Min) revert InsufficientAmount(amount1Optimal, amount1Min);
                (amount0, amount1) = (amount0Desired, amount1Optimal);
            } else {
                uint256 amount0Optimal = (amount1Desired * reserve0) / reserve1;
                if (amount0Optimal < amount0Min) revert InsufficientAmount(amount0Optimal, amount0Min);
                (amount0, amount1) = (amount0Optimal, amount1Desired);
            }
            liquidity = Math.min((amount0 * supply) / reserve0, (amount1 * supply) / reserve1);
        }
        if (amount0 < amount0Min) revert InsufficientAmount(amount0, amount0Min);
        if (amount1 < amount1Min) revert InsufficientAmount(amount1, amount1Min);
        if (liquidity == 0) revert InsufficientLiquidityMinted();

        token0.safeTransferFrom(msg.sender, address(this), amount0);
        token1.safeTransferFrom(msg.sender, address(this), amount1);
        _mint(to, liquidity);
        _update(reserve0 + amount0, reserve1 + amount1);
        emit Mint(msg.sender, to, amount0, amount1, liquidity);
    }

    /// @notice Burn `liquidity` LP tokens of the caller for their share of both reserves.
    function removeLiquidity(uint256 liquidity, uint256 amount0Min, uint256 amount1Min, address to)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        if (liquidity == 0) revert ZeroAmount();
        uint256 supply = totalSupply();
        amount0 = (liquidity * reserve0) / supply;
        amount1 = (liquidity * reserve1) / supply;
        if (amount0 < amount0Min) revert InsufficientAmount(amount0, amount0Min);
        if (amount1 < amount1Min) revert InsufficientAmount(amount1, amount1Min);
        if (amount0 == 0 || amount1 == 0) revert NoLiquidity();

        _burn(msg.sender, liquidity);
        _update(reserve0 - amount0, reserve1 - amount1);
        token0.safeTransfer(to, amount0);
        token1.safeTransfer(to, amount1);
        emit Burn(msg.sender, to, amount0, amount1, liquidity);
    }

    // ------------------------------------------------------------------ swaps

    /// @notice Sell `amountIn` of token0 (zeroForOne) or token1 for the other token, paying
    /// the 0.3% fee. Reverts unless at least `minOut` comes out.
    function swap(bool zeroForOne, uint256 amountIn, uint256 minOut, address to)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        amountOut = getAmountOut(zeroForOne, amountIn);
        if (amountOut == 0 || amountOut < minOut) revert InsufficientOutput(amountOut, minOut);

        (IERC20 tokenIn, IERC20 tokenOut) = zeroForOne ? (token0, token1) : (token1, token0);
        tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        tokenOut.safeTransfer(to, amountOut);
        if (zeroForOne) _update(reserve0 + amountIn, reserve1 - amountOut);
        else _update(reserve0 - amountOut, reserve1 + amountIn);
        swapCount++;
        emit Swap(msg.sender, to, zeroForOne, amountIn, amountOut, reserve0, reserve1, spotPrice());
    }

    // ------------------------------------------------------------------ views

    function getReserves() external view returns (uint256, uint256, uint64) {
        return (reserve0, reserve1, lastUpdated);
    }

    /// @notice token1 per token0, scaled by 1e8 (0 while the pool is empty).
    function spotPrice() public view returns (uint256) {
        return reserve0 == 0 ? 0 : (reserve1 * PRICE_SCALE) / reserve0;
    }

    /// @notice What selling `amountIn` returns now, after the 0.3% fee.
    function getAmountOut(bool zeroForOne, uint256 amountIn) public view returns (uint256) {
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        if (rIn == 0 || rOut == 0) revert NoLiquidity();
        uint256 inWithFee = amountIn * (BPS - FEE_BPS);
        return (inWithFee * rOut) / (rIn * BPS + inWithFee);
    }

    /// @notice A swap of `amountIn` quoted now: what comes out, its execution price
    /// (token1 per token0, 1e8), how much worse that is than the spot price (fee included),
    /// and the spot price after the swap.
    function quote(bool zeroForOne, uint256 amountIn)
        external
        view
        returns (uint256 amountOut, uint256 executionPrice, uint256 priceImpactBps, uint256 spotAfter)
    {
        amountOut = getAmountOut(zeroForOne, amountIn);
        uint256 spot = spotPrice();
        if (amountOut == 0 || amountIn == 0) return (amountOut, 0, BPS, spot);
        if (zeroForOne) {
            executionPrice = (amountOut * PRICE_SCALE) / amountIn;
            priceImpactBps = executionPrice >= spot ? 0 : ((spot - executionPrice) * BPS) / spot;
            spotAfter = ((reserve1 - amountOut) * PRICE_SCALE) / (reserve0 + amountIn);
        } else {
            executionPrice = (amountIn * PRICE_SCALE) / amountOut;
            priceImpactBps = executionPrice <= spot ? 0 : ((executionPrice - spot) * BPS) / spot;
            spotAfter = ((reserve1 + amountIn) * PRICE_SCALE) / (reserve0 - amountOut);
        }
    }

    /// @notice Depth: how much of the input token it takes to move the price of that token
    /// (in the other token) down by `impactBps`, fee included. For zeroForOne that is the
    /// token0 it takes to push the spot price down by impactBps; otherwise the token1 it
    /// takes to push it up by about as much.
    function depth(bool zeroForOne, uint256 impactBps) external view returns (uint256 amountIn) {
        if (impactBps == 0 || impactBps >= BPS) revert BadImpact(impactBps);
        uint256 rIn = zeroForOne ? reserve0 : reserve1;
        if (rIn == 0) revert NoLiquidity();
        // Constant product: the input's price falls by b when its reserve grows to rIn / sqrt(1 - b).
        uint256 root = Math.sqrt((BPS - impactBps) * 1e32); // sqrt(1 - b) * 1e18
        uint256 grown = Math.mulDiv(rIn, 1e18, root);
        amountIn = Math.mulDiv(grown - rIn, BPS, BPS - FEE_BPS);
    }

    function _update(uint256 r0, uint256 r1) internal {
        reserve0 = r0;
        reserve1 = r1;
        lastUpdated = uint64(block.timestamp);
        emit Sync(r0, r1, spotPrice());
    }
}
