// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IQorePQC} from "./interfaces/IQorePQC.sol";

/// @title TaskEscrow
/// @notice Holds the budget of one AI-agent task. A tool provider is paid only when the
/// agent submits a usage receipt signed with the gateway's ML-DSA-87 key, which this
/// contract checks on chain with QoreChain's pqcVerify precompile. The gateway's key is
/// read from the chain's own key registry on every charge, so a key it rotates is picked
/// up automatically.
///
/// What bounds a compromised agent, independently of any model:
///  - only the task's agent account can charge, and only approved providers get paid;
///  - each charge is capped (perCallCap) and the total is capped (the deposited budget);
///  - each receipt settles once, and only with a valid post-quantum signature;
///  - nothing can be charged after expiry, and unused budget always returns to the owner.
/// On QoreChain the agent's account can only reach this contract through its own scoped
/// EVM window, which bounds its transaction count, value and lifetime as well.
contract TaskEscrow {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    struct Task {
        address owner;
        address agent;
        address gateway;
        uint64 expiresAt;
        bool closed;
        uint256 budget;
        uint256 perCallCap;
        uint256 spent;
    }

    mapping(bytes32 taskId => Task) public tasks;
    mapping(bytes32 taskId => mapping(address provider => bool)) public isApprovedProvider;
    mapping(bytes32 receiptId => bool) public receiptSettled;

    event TaskOpened(
        bytes32 indexed taskId,
        address indexed owner,
        address agent,
        address gateway,
        uint256 budget,
        uint256 perCallCap,
        uint64 expiresAt
    );
    event ProviderApproved(bytes32 indexed taskId, address indexed provider);
    event Charged(
        bytes32 indexed taskId, bytes32 indexed receiptId, address indexed provider, uint256 amount, bytes32 resultHash
    );
    event TaskClosed(bytes32 indexed taskId, uint256 refund);

    error TaskExists();
    error UnknownTask();
    error NotOwner();
    error NotAgent();
    error TaskIsClosed();
    error TaskExpired();
    error ProviderNotApproved();
    error OverPerCallCap(uint256 amount, uint256 cap);
    error OverBudget(uint256 amount, uint256 remaining);
    error ReceiptAlreadySettled();
    error GatewayKeyNotRegistered();
    error GatewayKeyNotProven();
    error BadReceiptSignature();
    error TransferFailed();
    error ZeroAddress();
    error BadExpiry();

    /// @notice The owner deposits the task budget and names who may act.
    function openTask(
        bytes32 taskId,
        address agent,
        address gateway,
        uint256 perCallCap,
        uint64 expiresAt,
        address[] calldata providers
    ) external payable {
        if (tasks[taskId].owner != address(0)) revert TaskExists();
        if (agent == address(0) || gateway == address(0)) revert ZeroAddress();
        if (expiresAt <= block.timestamp) revert BadExpiry();

        tasks[taskId] = Task({
            owner: msg.sender,
            agent: agent,
            gateway: gateway,
            expiresAt: expiresAt,
            closed: false,
            budget: msg.value,
            perCallCap: perCallCap,
            spent: 0
        });
        for (uint256 i = 0; i < providers.length; i++) {
            if (providers[i] == address(0)) revert ZeroAddress();
            isApprovedProvider[taskId][providers[i]] = true;
            emit ProviderApproved(taskId, providers[i]);
        }
        emit TaskOpened(taskId, msg.sender, agent, gateway, msg.value, perCallCap, expiresAt);
    }

    /// @notice The exact bytes the gateway signs for a metered call. Bound to this chain,
    /// this contract and this task, so a receipt cannot be replayed anywhere else.
    function receiptMessage(bytes32 taskId, bytes32 receiptId, address provider, uint256 amount, bytes32 resultHash)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            "Qorax:receipt:v1", block.chainid, address(this), taskId, receiptId, provider, amount, resultHash
        );
    }

    /// @notice The agent settles one metered tool call against a gateway-signed receipt.
    function charge(
        bytes32 taskId,
        bytes32 receiptId,
        address payable provider,
        uint256 amount,
        bytes32 resultHash,
        bytes calldata gatewaySignature
    ) external {
        Task storage t = tasks[taskId];
        if (t.owner == address(0)) revert UnknownTask();
        if (msg.sender != t.agent) revert NotAgent();
        if (t.closed) revert TaskIsClosed();
        if (block.timestamp > t.expiresAt) revert TaskExpired();
        if (!isApprovedProvider[taskId][provider]) revert ProviderNotApproved();
        if (amount > t.perCallCap) revert OverPerCallCap(amount, t.perCallCap);
        if (amount > t.budget) revert OverBudget(amount, t.budget);
        if (receiptSettled[receiptId]) revert ReceiptAlreadySettled();

        _requireGatewaySignature(
            t.gateway, receiptMessage(taskId, receiptId, provider, amount, resultHash), gatewaySignature
        );

        receiptSettled[receiptId] = true;
        t.budget -= amount;
        t.spent += amount;
        emit Charged(taskId, receiptId, provider, amount, resultHash);

        (bool ok,) = provider.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @dev The gateway's ML-DSA-87 key comes from the chain's registry, never from the caller.
    function _requireGatewaySignature(address gateway, bytes memory message, bytes calldata signature) internal view {
        (bool registered,, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(gateway);
        if (!registered || pubkey.length == 0) revert GatewayKeyNotRegistered();
        if (!proven) revert GatewayKeyNotProven();
        if (!PQC_VERIFY.pqcVerify(pubkey, signature, message)) revert BadReceiptSignature();
    }

    /// @notice End the task and refund what is left, always to the owner. The owner can
    /// close at any time; after expiry anyone can, so funds are never stuck.
    function close(bytes32 taskId) external {
        Task storage t = tasks[taskId];
        if (t.owner == address(0)) revert UnknownTask();
        if (t.closed) revert TaskIsClosed();
        if (msg.sender != t.owner && block.timestamp <= t.expiresAt) revert NotOwner();

        t.closed = true;
        uint256 refund = t.budget;
        t.budget = 0;
        emit TaskClosed(taskId, refund);

        (bool ok,) = payable(t.owner).call{value: refund}("");
        if (!ok) revert TransferFailed();
    }
}
