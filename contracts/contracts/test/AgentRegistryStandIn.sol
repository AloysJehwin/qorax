// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// Test-only stand-in for the identity part of AgentRegistry (built in a parallel
/// workstream), mirroring the functions sealed delivery uses: an identity per EVM address,
/// registered by the address itself, whose `mlkemPublicKey` is the key deliverables are
/// sealed to (1,600 bytes ML-KEM-1024 || X25519, or 1,568). The real registry also checks
/// the address's ML-DSA-87 key on chain and supports registering on someone's behalf with
/// their consent signature; this one does not. Never deploy this.
contract AgentRegistryStandIn {
    uint256 public constant MAX_MLKEM_KEY = 4096;

    struct IdentityInput {
        string qorAddress;
        address evmAddress;
        bytes mlkemPublicKey;
        string endpoint;
        bytes32 metadataHash;
    }

    struct Identity {
        uint256 agentId;
        address owner;
        string qorAddress;
        address evmAddress;
        bytes32 mldsaKeyRef;
        bytes mlkemPublicKey;
        string endpoint;
        bytes32 metadataHash;
        uint64 registeredAt;
        uint64 updatedAt;
        bool revoked;
    }

    uint256 public identityCount;
    mapping(uint256 agentId => Identity) internal _identities;
    mapping(address evmAddress => uint256) public agentIdOf;

    event IdentityRegistered(uint256 indexed agentId, address indexed owner, address indexed evmAddress);
    event IdentityUpdated(uint256 indexed agentId, bytes32 mlkemKeyHash);

    error ZeroAddress();
    error EmptyField();
    error FieldTooLong();
    error AlreadyRegistered(address evmAddress);
    error UnknownAgent();
    error NotAuthorized();

    function register(IdentityInput calldata input, bytes calldata) external returns (uint256 agentId) {
        if (input.evmAddress == address(0)) revert ZeroAddress();
        if (bytes(input.qorAddress).length == 0) revert EmptyField();
        if (input.mlkemPublicKey.length > MAX_MLKEM_KEY) revert FieldTooLong();
        if (agentIdOf[input.evmAddress] != 0) revert AlreadyRegistered(input.evmAddress);
        if (msg.sender != input.evmAddress) revert NotAuthorized();
        agentId = ++identityCount;
        Identity storage id = _identities[agentId];
        id.agentId = agentId;
        id.owner = msg.sender;
        id.qorAddress = input.qorAddress;
        id.evmAddress = input.evmAddress;
        id.mlkemPublicKey = input.mlkemPublicKey;
        id.endpoint = input.endpoint;
        id.metadataHash = input.metadataHash;
        id.registeredAt = uint64(block.timestamp);
        id.updatedAt = uint64(block.timestamp);
        agentIdOf[input.evmAddress] = agentId;
        emit IdentityRegistered(agentId, msg.sender, input.evmAddress);
    }

    function setMlkemPublicKey(uint256 agentId, bytes calldata mlkemPublicKey) external {
        if (agentId == 0 || agentId > identityCount) revert UnknownAgent();
        Identity storage id = _identities[agentId];
        if (msg.sender != id.owner && msg.sender != id.evmAddress) revert NotAuthorized();
        if (mlkemPublicKey.length > MAX_MLKEM_KEY) revert FieldTooLong();
        id.mlkemPublicKey = mlkemPublicKey;
        id.updatedAt = uint64(block.timestamp);
        emit IdentityUpdated(agentId, keccak256(mlkemPublicKey));
    }

    function getIdentity(uint256 agentId) external view returns (Identity memory) {
        if (agentId == 0 || agentId > identityCount) revert UnknownAgent();
        return _identities[agentId];
    }
}
