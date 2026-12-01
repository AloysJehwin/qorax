// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ITaskEscrow} from "./interfaces/ITaskEscrow.sol";

interface ICapabilityRegistryView {
    function isUsable(bytes32 versionKey) external view returns (bool);
}

/// @title PolicyManager
/// @notice On-chain commitments for task grants and their delegation tree.
///
/// The owner of a TaskEscrow task records a root grant for the task's agent: which
/// capability versions it may use, its budget, per-call cap, call count and expiry. The
/// grant hash binds all of it to this chain, this contract, the task, the owner and a
/// nonce. A grantee can delegate to a child agent, and the contract checks that the child
/// never gets more than its parent: budget (all children together), per-call cap, calls,
/// expiry and capability set (a sorted list of version keys, which must be a subset).
/// Revoking a grant also deactivates everything delegated from it.
///
/// The money stays in TaskEscrow, which enforces payment on its own; these grants are what
/// the gateway checks (isActive, authorizes) before serving a call.
contract PolicyManager {
    uint8 public constant MAX_DEPTH = 8;
    uint256 public constant MAX_CAPABILITIES = 64;
    bytes32 public constant GRANT_DOMAIN = keccak256("qorax:grant:v1");

    struct GrantTerms {
        bytes32 taskId;
        address agent;
        /// CapabilityRegistry version keys, keccak256(abi.encode(capabilityId, version)),
        /// strictly ascending.
        bytes32[] capabilities;
        uint256 budget;
        uint256 perCallCap;
        uint32 maxCalls;
        uint64 expiresAt;
        uint256 nonce;
    }

    struct Grant {
        bytes32 taskId;
        /// The task owner at the root of the tree.
        address owner;
        /// Who created this grant: the owner for a root, the parent's agent for a child.
        address issuer;
        address agent;
        bytes32 parent;
        uint8 depth;
        bool revoked;
        uint32 maxCalls;
        uint64 expiresAt;
        uint64 createdAt;
        uint256 budget;
        uint256 perCallCap;
        /// Budget already handed to children.
        uint256 delegated;
        uint256 nonce;
        bytes32[] capabilities;
    }

    ITaskEscrow public immutable escrow;
    /// Optional: when set, every capability in a new grant must be usable there.
    ICapabilityRegistryView public immutable capabilityRegistry;

    mapping(bytes32 grantHash => Grant) internal _grants;
    mapping(bytes32 grantHash => bytes32[]) internal _children;
    mapping(bytes32 taskId => bytes32[]) internal _grantsOfTask;
    mapping(address issuer => mapping(uint256 nonce => bool)) public nonceUsed;

    event GrantRecorded(
        bytes32 indexed grantHash,
        bytes32 indexed taskId,
        bytes32 indexed parent,
        address owner,
        address issuer,
        address agent,
        uint256 budget,
        uint256 perCallCap,
        uint32 maxCalls,
        uint64 expiresAt,
        bytes32[] capabilities
    );
    event GrantRevoked(bytes32 indexed grantHash, address indexed by);

    error ZeroAddress();
    error UnknownTask();
    error NotTaskOwner();
    error TaskClosed();
    error AgentMismatch();
    error ExceedsTask();
    error BadExpiry();
    error BadLimits();
    error NoCapabilities();
    error TooManyCapabilities();
    error CapabilitiesNotSorted();
    error CapabilityNotUsable(bytes32 versionKey);
    error NonceUsed();
    error GrantExists();
    error UnknownGrant();
    error NotGrantee();
    error GrantNotActive();
    error TooDeep();
    error TaskMismatch();
    error ExceedsParentBudget(uint256 requested, uint256 available);
    error ExceedsParentPerCallCap();
    error ExceedsParentCalls();
    error ExceedsParentExpiry();
    error CapabilityNotInParent(bytes32 versionKey);
    error NotAuthorized();
    error AlreadyRevoked();

    constructor(ITaskEscrow escrow_, ICapabilityRegistryView capabilityRegistry_) {
        if (address(escrow_) == address(0)) revert ZeroAddress();
        escrow = escrow_;
        capabilityRegistry = capabilityRegistry_;
    }

    /// @notice The commitment for a grant: chain, contract, owner, parent and every term.
    function grantHash(address owner, bytes32 parent, GrantTerms memory t) public view returns (bytes32) {
        return keccak256(abi.encode(GRANT_DOMAIN, block.chainid, address(this), owner, parent, t));
    }

    /// @notice The task owner records the root grant for the task's agent. It cannot promise
    /// more than the escrow holds: budget, per-call cap and expiry stay within the task's.
    function recordGrant(GrantTerms calldata t) external returns (bytes32 h) {
        _checkAgainstTask(t);
        _checkTerms(t);
        h = _store(t, msg.sender, bytes32(0), 0);
    }

    /// @notice A grantee hands part of its authority to a child agent.
    function delegate(bytes32 parentHash, GrantTerms calldata t) external returns (bytes32 h) {
        Grant storage p = _grants[parentHash];
        if (p.createdAt == 0) revert UnknownGrant();
        if (msg.sender != p.agent) revert NotGrantee();
        if (!isActive(parentHash)) revert GrantNotActive();
        if (p.depth >= MAX_DEPTH) revert TooDeep();
        if (t.taskId != p.taskId) revert TaskMismatch();
        _checkTerms(t);

        uint256 available = p.budget - p.delegated;
        if (t.budget > available) revert ExceedsParentBudget(t.budget, available);
        if (t.perCallCap > p.perCallCap) revert ExceedsParentPerCallCap();
        if (t.maxCalls > p.maxCalls) revert ExceedsParentCalls();
        if (t.expiresAt > p.expiresAt) revert ExceedsParentExpiry();
        _requireSubset(t.capabilities, p.capabilities);

        p.delegated += t.budget;
        h = _store(t, p.owner, parentHash, p.depth + 1);
        _children[parentHash].push(h);
    }

    /// @notice Revoke a grant (its owner or issuer). Everything delegated from it stops too.
    function revoke(bytes32 h) external {
        Grant storage g = _grants[h];
        if (g.createdAt == 0) revert UnknownGrant();
        if (msg.sender != g.owner && msg.sender != g.issuer) revert NotAuthorized();
        if (g.revoked) revert AlreadyRevoked();
        g.revoked = true;
        emit GrantRevoked(h, msg.sender);
    }

    /// @notice Recorded, unexpired, neither it nor any ancestor revoked, and the task open.
    function isActive(bytes32 h) public view returns (bool) {
        Grant storage g = _grants[h];
        if (g.createdAt == 0 || block.timestamp > g.expiresAt) return false;
        bytes32 cur = h;
        for (uint256 i = 0; i <= MAX_DEPTH; i++) {
            Grant storage c = _grants[cur];
            if (c.revoked) return false;
            if (c.parent == bytes32(0)) break;
            cur = c.parent;
        }
        (,,,, bool closed,,,) = escrow.tasks(g.taskId);
        return !closed;
    }

    /// @notice What the gateway asks before serving one call.
    function authorizes(bytes32 h, address agent, bytes32 versionKey, uint256 amount) external view returns (bool) {
        Grant storage g = _grants[h];
        return g.agent == agent && amount <= g.perCallCap && _contains(g.capabilities, versionKey) && isActive(h);
    }

    function allowsCapability(bytes32 h, bytes32 versionKey) external view returns (bool) {
        return _contains(_grants[h].capabilities, versionKey);
    }

    function getGrant(bytes32 h) external view returns (Grant memory) {
        if (_grants[h].createdAt == 0) revert UnknownGrant();
        return _grants[h];
    }

    function childrenOf(bytes32 h) external view returns (bytes32[] memory) {
        return _children[h];
    }

    function grantsOfTask(bytes32 taskId) external view returns (bytes32[] memory) {
        return _grantsOfTask[taskId];
    }

    // ---------------------------------------------------------------- internal

    function _readOpenTask(bytes32 taskId)
        internal
        view
        returns (address owner, address agent, uint64 expiresAt, uint256 budget, uint256 perCallCap)
    {
        bool closed;
        (owner, agent,, expiresAt, closed, budget, perCallCap,) = escrow.tasks(taskId);
        if (owner == address(0)) revert UnknownTask();
        if (closed) revert TaskClosed();
    }

    function _checkAgainstTask(GrantTerms calldata t) internal view {
        (address owner, address agent, uint64 expiresAt, uint256 budget, uint256 perCallCap) = _readOpenTask(t.taskId);
        if (msg.sender != owner) revert NotTaskOwner();
        if (t.agent != agent) revert AgentMismatch();
        if (t.budget > budget || t.perCallCap > perCallCap || t.expiresAt > expiresAt) revert ExceedsTask();
    }

    function _checkTerms(GrantTerms calldata t) internal view {
        if (t.agent == address(0)) revert ZeroAddress();
        if (t.expiresAt <= block.timestamp) revert BadExpiry();
        if (t.maxCalls == 0 || t.perCallCap > t.budget) revert BadLimits();
        uint256 n = t.capabilities.length;
        if (n == 0) revert NoCapabilities();
        if (n > MAX_CAPABILITIES) revert TooManyCapabilities();
        for (uint256 i = 0; i < n; i++) {
            if (i > 0 && t.capabilities[i] <= t.capabilities[i - 1]) revert CapabilitiesNotSorted();
            if (address(capabilityRegistry) != address(0) && !capabilityRegistry.isUsable(t.capabilities[i])) {
                revert CapabilityNotUsable(t.capabilities[i]);
            }
        }
        if (nonceUsed[msg.sender][t.nonce]) revert NonceUsed();
    }

    function _store(GrantTerms calldata t, address owner, bytes32 parent, uint8 depth) internal returns (bytes32 h) {
        h = grantHash(owner, parent, t);
        Grant storage g = _grants[h];
        if (g.createdAt != 0) revert GrantExists();
        nonceUsed[msg.sender][t.nonce] = true;
        g.taskId = t.taskId;
        g.owner = owner;
        g.issuer = msg.sender;
        g.agent = t.agent;
        g.parent = parent;
        g.depth = depth;
        g.maxCalls = t.maxCalls;
        g.expiresAt = t.expiresAt;
        g.createdAt = uint64(block.timestamp);
        g.budget = t.budget;
        g.perCallCap = t.perCallCap;
        g.nonce = t.nonce;
        g.capabilities = t.capabilities;
        _grantsOfTask[t.taskId].push(h);
        _emitRecorded(h);
    }

    function _emitRecorded(bytes32 h) internal {
        Grant storage g = _grants[h];
        emit GrantRecorded(
            h, g.taskId, g.parent, g.owner, g.issuer, g.agent, g.budget, g.perCallCap, g.maxCalls, g.expiresAt, g.capabilities
        );
    }

    /// @dev Both lists are strictly ascending: one merge pass.
    function _requireSubset(bytes32[] calldata child, bytes32[] storage parent) internal view {
        uint256 j = 0;
        uint256 m = parent.length;
        for (uint256 i = 0; i < child.length; i++) {
            while (j < m && parent[j] < child[i]) j++;
            if (j == m || parent[j] != child[i]) revert CapabilityNotInParent(child[i]);
            j++;
        }
    }

    function _contains(bytes32[] storage list, bytes32 key) internal view returns (bool) {
        uint256 lo = 0;
        uint256 hi = list.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            bytes32 v = list[mid];
            if (v == key) return true;
            if (v < key) lo = mid + 1;
            else hi = mid;
        }
        return false;
    }
}
