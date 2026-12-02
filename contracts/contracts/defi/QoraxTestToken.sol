// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title QoraxTestToken
/// @notice A TESTNET TEST TOKEN. It has no value, is not redeemable for anything and is
/// not a stablecoin or a wrapped asset. Qorax deploys two of them on the QoreChain Diana
/// testnet, "qUSD" and "qETH", so the Liquidity Guardian demo has something to trade.
///
/// Anyone can take `faucetAmount` per call from the faucet, up to `faucetDailyCap` per
/// address per UTC day. The deployer (`minter`) can mint any amount, which it uses to seed
/// the demo pool and the simulated traders.
contract QoraxTestToken is ERC20 {
    string public constant NOTICE = "Qorax testnet test token. No value. Not redeemable.";

    address public immutable minter;
    /// Tokens one faucet call gives.
    uint256 public immutable faucetAmount;
    /// Most one address can take from the faucet in one UTC day.
    uint256 public immutable faucetDailyCap;

    /// account => UTC day (block.timestamp / 1 days) => tokens taken from the faucet that day.
    mapping(address => mapping(uint256 => uint256)) public faucetClaimed;

    event FaucetDrip(address indexed to, uint256 amount, uint256 indexed day, uint256 claimedToday);

    error NotMinter();
    error FaucetDailyCapReached(uint256 claimedToday, uint256 cap);
    error BadFaucetConfig();

    constructor(string memory name_, string memory symbol_, uint256 faucetAmount_, uint256 faucetDailyCap_)
        ERC20(name_, symbol_)
    {
        if (faucetAmount_ == 0 || faucetDailyCap_ < faucetAmount_) revert BadFaucetConfig();
        minter = msg.sender;
        faucetAmount = faucetAmount_;
        faucetDailyCap = faucetDailyCap_;
    }

    /// @notice Take `faucetAmount` test tokens, within the daily cap for the caller.
    function faucet() external returns (uint256 amount) {
        uint256 day = block.timestamp / 1 days;
        uint256 claimed = faucetClaimed[msg.sender][day] + faucetAmount;
        if (claimed > faucetDailyCap) revert FaucetDailyCapReached(faucetClaimed[msg.sender][day], faucetDailyCap);
        faucetClaimed[msg.sender][day] = claimed;
        _mint(msg.sender, faucetAmount);
        emit FaucetDrip(msg.sender, faucetAmount, day, claimed);
        return faucetAmount;
    }

    /// @notice What `account` can still take from the faucet today.
    function faucetRemaining(address account) external view returns (uint256) {
        uint256 claimed = faucetClaimed[account][block.timestamp / 1 days];
        return claimed >= faucetDailyCap ? 0 : faucetDailyCap - claimed;
    }

    /// @notice The deployer mints test tokens (pool seeding, simulated traders).
    function mint(address to, uint256 amount) external {
        if (msg.sender != minter) revert NotMinter();
        _mint(to, amount);
    }
}
