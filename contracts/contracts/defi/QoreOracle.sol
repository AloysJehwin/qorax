// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {PqcAuth} from "../registry/PqcAuth.sol";

/// The AgentRegistry view the oracle needs (same signature as AgentRegistry.providerInfo).
interface IOracleProviderRegistry {
    function providerInfo(uint256 agentId)
        external
        view
        returns (address owner, address evmAddress, bytes32 mldsaKeyRef, bool active, string memory qorAddress);
}

/// @title QoreOracle
/// @notice A post-quantum PULL oracle. The oracle provider (an identity in AgentRegistry)
/// signs each price report with its ML-DSA-87 key off chain; whoever needs the price
/// carries the report and the signature into their own transaction. The contract checks
/// the signature with QoreChain's pqcVerify precompile against the key the chain's PQC
/// module holds for the provider, never a key from the caller.
///
/// A report is { pair, price (1e8), timestamp, round, sourcesHash }. The signed bytes are
/// abi.encode(DOMAIN, chainid, this oracle, pair, price, timestamp, round, sourcesHash),
/// so a report signed for another chain, another oracle or another purpose is useless here.
///
/// verifyReport is a view any contract can call: it checks the signature, that the provider
/// identity is live and its key not rotated, and that the report is fresh. push also stores
/// the report as the latest for its pair, refusing older rounds (monotonic).
contract QoreOracle {
    struct Report {
        /// keccak256 of the pair symbol, e.g. keccak256("ETH/USD").
        bytes32 pair;
        /// Price of the base in the quote, scaled by 1e8.
        uint256 price;
        /// When the provider observed the price (unix seconds).
        uint64 timestamp;
        /// Strictly increasing per pair across stored reports.
        uint64 round;
        /// Hash of the source observations the price was computed from (provider-defined).
        bytes32 sourcesHash;
    }

    struct Latest {
        uint256 price;
        uint64 timestamp;
        uint64 round;
        bytes32 sourcesHash;
        bytes32 digest;
    }

    bytes32 public constant DOMAIN = keccak256("qorax:oracle-report:v1");
    uint8 public constant DECIMALS = 8;
    /// How far ahead of the block a report's timestamp may be (clock skew).
    uint64 public constant MAX_FUTURE_SKEW = 120;
    uint64 public constant MIN_MAX_AGE = 30;
    uint64 public constant MAX_MAX_AGE = 1 days;

    IOracleProviderRegistry public immutable agentRegistry;
    /// The identity whose ML-DSA-87 key must sign every report.
    uint256 public immutable providerAgentId;

    address public owner;
    /// A report older than this (seconds) is stale.
    uint64 public maxAge;
    mapping(bytes32 pair => Latest) public latest;

    event PriceUpdated(
        bytes32 indexed pair, uint256 price, uint64 timestamp, uint64 indexed round, bytes32 sourcesHash, address indexed relayer
    );
    event MaxAgeSet(uint64 maxAge);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error BadMaxAge(uint64 maxAge);
    error ZeroPrice();
    error ZeroRound();
    error StaleReport(uint64 timestamp, uint256 nowTs, uint64 maxAge);
    error ReportFromFuture(uint64 timestamp, uint256 nowTs);
    error ProviderInactive(uint256 agentId);
    error ProviderKeyRotated(uint256 agentId);
    error OldRound(uint64 round, uint64 latestRound);
    error OlderThanLatest(uint64 timestamp, uint64 latestTimestamp);
    error RoundConflict(uint64 round);
    error NoPrice(bytes32 pair);

    constructor(IOracleProviderRegistry agentRegistry_, uint256 providerAgentId_, uint64 maxAge_) {
        if (maxAge_ < MIN_MAX_AGE || maxAge_ > MAX_MAX_AGE) revert BadMaxAge(maxAge_);
        agentRegistry = agentRegistry_;
        providerAgentId = providerAgentId_;
        maxAge = maxAge_;
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        emit MaxAgeSet(maxAge_);
    }

    // ------------------------------------------------------------------ messages

    /// @notice keccak256 of a pair symbol, e.g. pairId("ETH/USD").
    function pairId(string calldata symbol) external pure returns (bytes32) {
        return keccak256(bytes(symbol));
    }

    /// @notice The exact bytes the provider signs with ML-DSA-87.
    function reportMessage(Report calldata r) public view returns (bytes memory) {
        return abi.encode(DOMAIN, block.chainid, address(this), r.pair, r.price, r.timestamp, r.round, r.sourcesHash);
    }

    function reportDigest(Report calldata r) public view returns (bytes32) {
        return keccak256(reportMessage(r));
    }

    /// @notice The provider's EVM address and whether its identity can sign reports now.
    function provider() external view returns (address evmAddress, bool active, string memory qorAddress) {
        (, evmAddress,, active, qorAddress) = agentRegistry.providerInfo(providerAgentId);
    }

    // ------------------------------------------------------------------ verify and store

    /// @notice Revert unless `signature` is the provider's ML-DSA-87 signature over this
    /// report and the report is fresh. Returns the price. Stores nothing: any contract can
    /// call it to use a price without trusting the caller.
    function verifyReport(Report calldata r, bytes calldata signature) public view returns (uint256 price) {
        if (r.price == 0) revert ZeroPrice();
        if (r.round == 0) revert ZeroRound();
        if (r.timestamp > block.timestamp + MAX_FUTURE_SKEW) revert ReportFromFuture(r.timestamp, block.timestamp);
        if (block.timestamp > uint256(r.timestamp) + maxAge) revert StaleReport(r.timestamp, block.timestamp, maxAge);

        (, address signer, bytes32 keyRef, bool active,) = agentRegistry.providerInfo(providerAgentId);
        if (!active) revert ProviderInactive(providerAgentId);
        // The key comes from the chain's PQC module (pqcKeyStatus), checked by pqcVerify.
        bytes32 ref = PqcAuth.requireSignature(signer, reportMessage(r), signature);
        // The identity recorded the key it was registered with: a rotated key must be refreshed there first.
        if (ref != keyRef) revert ProviderKeyRotated(providerAgentId);
        return r.price;
    }

    /// @notice Verify a report and make it the latest for its pair. Rounds only move
    /// forward: an older round is refused, and the current round is accepted again only
    /// with exactly the same report (so contracts can pass the latest report through).
    function push(Report calldata r, bytes calldata signature) external returns (uint256 price) {
        price = verifyReport(r, signature);
        Latest storage l = latest[r.pair];
        bytes32 digest = reportDigest(r);
        if (r.round < l.round) revert OldRound(r.round, l.round);
        if (r.round == l.round) {
            if (digest != l.digest) revert RoundConflict(r.round);
            return price;
        }
        if (r.timestamp < l.timestamp) revert OlderThanLatest(r.timestamp, l.timestamp);
        latest[r.pair] = Latest({price: r.price, timestamp: r.timestamp, round: r.round, sourcesHash: r.sourcesHash, digest: digest});
        emit PriceUpdated(r.pair, r.price, r.timestamp, r.round, r.sourcesHash, msg.sender);
    }

    /// @notice The latest stored price of a pair, reverting when there is none or it is stale.
    function freshPrice(bytes32 pair) external view returns (uint256 price, uint64 timestamp, uint64 round) {
        Latest storage l = latest[pair];
        if (l.round == 0) revert NoPrice(pair);
        if (block.timestamp > uint256(l.timestamp) + maxAge) revert StaleReport(l.timestamp, block.timestamp, maxAge);
        return (l.price, l.timestamp, l.round);
    }

    // ------------------------------------------------------------------ admin

    function setMaxAge(uint64 maxAge_) external {
        if (msg.sender != owner) revert NotOwner();
        if (maxAge_ < MIN_MAX_AGE || maxAge_ > MAX_MAX_AGE) revert BadMaxAge(maxAge_);
        maxAge = maxAge_;
        emit MaxAgeSet(maxAge_);
    }

    function transferOwnership(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
