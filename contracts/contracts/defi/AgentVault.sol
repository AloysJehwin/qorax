// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {QoreOracle} from "./QoreOracle.sol";

/// The pool surface the vault trades through (QoreAMM).
interface IAgentVaultPool {
    function token0() external view returns (IERC20);
    function token1() external view returns (IERC20);
    function getAmountOut(bool zeroForOne, uint256 amountIn) external view returns (uint256);
    function swap(bool zeroForOne, uint256 amountIn, uint256 minOut, address to) external returns (uint256);
}

/// @title AgentVault
/// @notice One owner's vault for an AI agent to trade inside an on-chain MANDATE. The agent
/// (the executor) never holds the funds: it can only ask the vault to swap, and the vault
/// refuses anything outside the mandate:
///
///  - only the mandate's executor, before the mandate expires, while not paused;
///  - only through a pool the owner allowed;
///  - only against a fresh price report signed with the oracle provider's ML-DSA-87 key,
///    checked on chain by QoreOracle with pqcVerify (old rounds refused);
///  - at most maxTradeQuotePerTx per trade and maxTradeQuotePerDay per UTC day, valued in
///    the quote token at the oracle price;
///  - only if the pool pays at least the oracle price minus maxSlippageBps.
///
/// The optional cash-out rule lets the executor sell all of the base token for the quote
/// token once the oracle price is below `cashOutBelowPrice`. It obeys the slippage bound but
/// not the trade caps, because getting out is the point of the rule.
///
/// The owner can deposit, withdraw at any time (paused or not), change or revoke the
/// mandate, and pause. Pools are QoreAMM pairs whose token0 is the base and token1 the quote
/// of the mandate's oracle pair; both demo tokens have 18 decimals.
contract AgentVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Mandate {
        /// The agent's EVM address: the only account that can trade.
        address executor;
        /// Unix seconds; no trade after this.
        uint64 expiresAt;
        /// QoreOracle pair id the allowed pools trade, e.g. keccak256("ETH/USD").
        bytes32 pair;
        /// Largest trade, in quote-token units (valued at the oracle price).
        uint256 maxTradeQuotePerTx;
        /// Most the executor can trade per UTC day, in quote-token units.
        uint256 maxTradeQuotePerDay;
        /// Worst execution allowed, in basis points below the oracle price.
        uint16 maxSlippageBps;
        /// Cash-out rule: sell all base for quote when the oracle price (1e8) is below this. 0 = off.
        uint256 cashOutBelowPrice;
        /// What the owner lets the agents spend on paid data (x402 ticks). Recorded here for
        /// the agents and the UI; those payments happen off this vault.
        uint256 dataBudgetWei;
    }

    /// One executed trade, gathered in memory for the Rebalanced event.
    struct Fill {
        address pool;
        bool zeroForOne;
        uint256 amountIn;
        uint256 amountOut;
        uint256 oraclePrice;
        uint256 executionPrice;
        uint64 round;
        uint256 tradeQuote;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_SCALE = 1e8;
    uint16 public constant MAX_SLIPPAGE_BPS = 2_000;

    address public immutable owner;
    QoreOracle public immutable oracle;

    Mandate internal _mandate;
    address[] internal _pools;
    mapping(address pool => bool) public poolAllowed;
    uint64 public mandateVersion;
    bool public paused;

    /// UTC day (block.timestamp / 1 days) the daily counter belongs to.
    uint256 public currentDay;
    /// Quote value traded by the executor on currentDay.
    uint256 public spentToday;
    uint256 public tradeCount;

    event Deposited(address indexed token, address indexed from, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event MandateSet(
        uint64 indexed version,
        address indexed executor,
        uint64 expiresAt,
        bytes32 pair,
        uint256 maxTradeQuotePerTx,
        uint256 maxTradeQuotePerDay,
        uint16 maxSlippageBps,
        uint256 cashOutBelowPrice,
        uint256 dataBudgetWei,
        address[] pools
    );
    event ExecutorRevoked(address indexed executor);
    event PausedSet(bool paused);
    event Rebalanced(
        address indexed executor,
        address indexed pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 amountOut,
        uint256 oraclePrice,
        uint256 executionPrice,
        uint64 round,
        uint256 tradeQuote,
        uint256 spentToday
    );
    event CashedOut(
        address indexed executor,
        address indexed pool,
        uint256 amountIn,
        uint256 amountOut,
        uint256 oraclePrice,
        uint256 threshold,
        uint64 round
    );

    error NotOwner();
    error NotExecutor(address caller);
    error MandateExpired(uint64 expiresAt, uint256 nowTs);
    error VaultPaused();
    error PoolNotAllowed(address pool);
    error WrongPair(bytes32 pair, bytes32 mandatePair);
    error ZeroAmount();
    error OverPerTxCap(uint256 tradeQuote, uint256 cap);
    error OverDailyCap(uint256 wouldSpend, uint256 cap);
    error SlippageTooHigh(uint256 executionPrice, uint256 oraclePrice, uint16 maxSlippageBps);
    error NoCashOutRule();
    error CashOutNotTriggered(uint256 oraclePrice, uint256 threshold);
    error BadMandate(string reason);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_, QoreOracle oracle_) {
        owner = owner_;
        oracle = oracle_;
    }

    // ------------------------------------------------------------------ owner

    /// @notice Move `amount` of `token` from the owner into the vault (approve first).
    function deposit(IERC20 token, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(address(token), msg.sender, amount);
    }

    /// @notice The owner takes funds out, at any time, paused or not.
    function withdraw(IERC20 token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        token.safeTransfer(to, amount);
        emit Withdrawn(address(token), to, amount);
    }

    /// @notice Replace the mandate and its allowed pools.
    function setMandate(Mandate calldata m, address[] calldata pools_) external onlyOwner {
        if (m.executor == address(0)) revert BadMandate("executor");
        if (m.expiresAt <= block.timestamp) revert BadMandate("expiry");
        if (m.maxTradeQuotePerTx == 0 || m.maxTradeQuotePerTx > m.maxTradeQuotePerDay) revert BadMandate("caps");
        if (m.maxSlippageBps == 0 || m.maxSlippageBps > MAX_SLIPPAGE_BPS) revert BadMandate("slippage");
        if (pools_.length == 0 || pools_.length > 8) revert BadMandate("pools");
        for (uint256 i = 0; i < _pools.length; i++) poolAllowed[_pools[i]] = false;
        delete _pools;
        for (uint256 i = 0; i < pools_.length; i++) {
            if (pools_[i] == address(0) || poolAllowed[pools_[i]]) revert BadMandate("pools");
            poolAllowed[pools_[i]] = true;
            _pools.push(pools_[i]);
        }
        _mandate = m;
        mandateVersion++;
        emit MandateSet(
            mandateVersion,
            m.executor,
            m.expiresAt,
            m.pair,
            m.maxTradeQuotePerTx,
            m.maxTradeQuotePerDay,
            m.maxSlippageBps,
            m.cashOutBelowPrice,
            m.dataBudgetWei,
            pools_
        );
    }

    /// @notice Remove the executor: no trade until a new mandate is set.
    function revokeExecutor() external onlyOwner {
        address was = _mandate.executor;
        _mandate.executor = address(0);
        emit ExecutorRevoked(was);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    // ------------------------------------------------------------------ executor

    /// @notice Swap inside the mandate. `report` and `signature` are a price report from the
    /// oracle provider (QoreOracle checks the ML-DSA-87 signature and freshness, and stores it).
    function rebalance(
        address pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 minOut,
        QoreOracle.Report calldata report,
        bytes calldata signature
    ) external nonReentrant returns (uint256 amountOut) {
        Mandate storage m = _checkExecutor();
        if (!poolAllowed[pool]) revert PoolNotAllowed(pool);
        if (amountIn == 0) revert ZeroAmount();
        Fill memory f;
        f.pool = pool;
        f.zeroForOne = zeroForOne;
        f.amountIn = amountIn;
        f.round = report.round;
        f.oraclePrice = _oraclePrice(m, report, signature);
        f.tradeQuote = _spend(m, zeroForOne, amountIn, f.oraclePrice);
        (f.amountOut, f.executionPrice) = _swapWithinSlippage(pool, zeroForOne, amountIn, minOut, f.oraclePrice, m.maxSlippageBps);
        tradeCount++;
        emit Rebalanced(
            msg.sender, f.pool, f.zeroForOne, f.amountIn, f.amountOut, f.oraclePrice, f.executionPrice, f.round, f.tradeQuote, spentToday
        );
        return f.amountOut;
    }

    /// @notice The cash-out rule: once the oracle price is below the mandate's threshold,
    /// sell all of the pool's base token held by the vault for the quote token.
    function cashOut(address pool, uint256 minOut, QoreOracle.Report calldata report, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        Mandate storage m = _checkExecutor();
        if (m.cashOutBelowPrice == 0) revert NoCashOutRule();
        if (!poolAllowed[pool]) revert PoolNotAllowed(pool);
        uint256 price = _oraclePrice(m, report, signature);
        if (price >= m.cashOutBelowPrice) revert CashOutNotTriggered(price, m.cashOutBelowPrice);
        uint256 amountIn = IAgentVaultPool(pool).token0().balanceOf(address(this));
        if (amountIn == 0) revert ZeroAmount();
        (amountOut,) = _swapWithinSlippage(pool, true, amountIn, minOut, price, m.maxSlippageBps);
        tradeCount++;
        emit CashedOut(msg.sender, pool, amountIn, amountOut, price, m.cashOutBelowPrice, report.round);
    }

    // ------------------------------------------------------------------ views

    function mandate() external view returns (Mandate memory) {
        return _mandate;
    }

    function pools() external view returns (address[] memory) {
        return _pools;
    }

    /// @notice What the executor can still trade today, in quote-token units.
    function remainingToday() external view returns (uint256) {
        uint256 spent = block.timestamp / 1 days == currentDay ? spentToday : 0;
        return spent >= _mandate.maxTradeQuotePerDay ? 0 : _mandate.maxTradeQuotePerDay - spent;
    }

    /// @notice Whether `account` could trade now (ignoring the report, pool and size).
    function canTrade(address account) external view returns (bool) {
        return !paused && account != address(0) && account == _mandate.executor && block.timestamp <= _mandate.expiresAt;
    }

    // ------------------------------------------------------------------ internal

    function _checkExecutor() internal view returns (Mandate storage m) {
        m = _mandate;
        if (paused) revert VaultPaused();
        if (m.executor == address(0) || msg.sender != m.executor) revert NotExecutor(msg.sender);
        if (block.timestamp > m.expiresAt) revert MandateExpired(m.expiresAt, block.timestamp);
    }

    function _oraclePrice(Mandate storage m, QoreOracle.Report calldata report, bytes calldata signature)
        internal
        returns (uint256)
    {
        if (report.pair != m.pair) revert WrongPair(report.pair, m.pair);
        // Fresh, signed by the provider (pqcVerify), and not an older round than the oracle has.
        return oracle.push(report, signature);
    }

    /// Value the trade in the quote token at the oracle price and count it against both caps.
    function _spend(Mandate storage m, bool zeroForOne, uint256 amountIn, uint256 price) internal returns (uint256 tradeQuote) {
        tradeQuote = zeroForOne ? (amountIn * price) / PRICE_SCALE : amountIn;
        if (tradeQuote > m.maxTradeQuotePerTx) revert OverPerTxCap(tradeQuote, m.maxTradeQuotePerTx);
        uint256 day = block.timestamp / 1 days;
        if (day != currentDay) {
            currentDay = day;
            spentToday = 0;
        }
        if (spentToday + tradeQuote > m.maxTradeQuotePerDay) revert OverDailyCap(spentToday + tradeQuote, m.maxTradeQuotePerDay);
        spentToday += tradeQuote;
    }

    function _swapWithinSlippage(
        address pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 minOut,
        uint256 price,
        uint16 maxSlippageBps
    ) internal returns (uint256 amountOut, uint256 executionPrice) {
        IAgentVaultPool amm = IAgentVaultPool(pool);
        // What the oracle says amountIn is worth, and the least the vault accepts for it.
        uint256 fair = zeroForOne ? (amountIn * price) / PRICE_SCALE : (amountIn * PRICE_SCALE) / price;
        uint256 floor = (fair * (BPS - maxSlippageBps)) / BPS;
        uint256 quoted = amm.getAmountOut(zeroForOne, amountIn);
        executionPrice = _executionPrice(zeroForOne, amountIn, quoted);
        if (quoted < floor || quoted == 0) revert SlippageTooHigh(executionPrice, price, maxSlippageBps);

        IERC20 tokenIn = zeroForOne ? amm.token0() : amm.token1();
        tokenIn.forceApprove(pool, amountIn);
        amountOut = amm.swap(zeroForOne, amountIn, minOut > floor ? minOut : floor, address(this));
        tokenIn.forceApprove(pool, 0);
    }

    /// Quote per base, 1e8, whichever way the swap goes.
    function _executionPrice(bool zeroForOne, uint256 amountIn, uint256 amountOut) internal pure returns (uint256) {
        if (zeroForOne) return (amountOut * PRICE_SCALE) / amountIn;
        return amountOut == 0 ? type(uint256).max : (amountIn * PRICE_SCALE) / amountOut;
    }
}
