// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IQorePQC} from "../interfaces/IQorePQC.sol";

interface ITaskEscrowTasks {
    function tasks(bytes32 taskId)
        external
        view
        returns (
            address owner,
            address agent,
            address gateway,
            uint64 expiresAt,
            bool closed,
            uint256 budget,
            uint256 perCallCap,
            uint256 spent
        );
}

/// Test-only stand-in for DeliverableRegistry (built in a parallel workstream), mirroring
/// its interface: deliverableMessage (domain, chain id, contract, task, both hashes,
/// keccak256(uri)), anchor by the task's agent with an ML-DSA-87 signature checked by
/// pqcVerify against the agent's registered key, one token per (task, content), minted to
/// the task owner, accept by the owner, deliverables(tokenId) as a struct. Minimal ERC-721
/// (mint, ownerOf, balanceOf, Transfer), no OpenZeppelin. It lets the Qorax client
/// (packages/core/src/deliver.ts) be tested end to end before the merge. Never deploy this.
contract DeliverableRegistryStandIn {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);
    uint256 public constant MAX_URI = 512;

    struct Deliverable {
        bytes32 taskId;
        bytes32 contentHash;
        bytes32 sealedHash;
        address agent;
        address owner;
        uint64 anchoredAt;
        uint64 acceptedAt;
        bool accepted;
        string uri;
    }

    address public immutable escrow;
    uint256 public totalMinted;
    mapping(uint256 tokenId => Deliverable) internal _deliverables;
    mapping(bytes32 taskId => mapping(bytes32 contentHash => uint256)) public tokenOf;
    mapping(address owner => uint256) public balanceOf;
    mapping(uint256 tokenId => address) internal _owners;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event DeliverableAnchored(
        bytes32 indexed taskId, uint256 indexed tokenId, bytes32 contentHash, bytes32 sealedHash, string uri
    );
    event DeliverableAccepted(bytes32 indexed taskId, uint256 indexed tokenId, address indexed owner);

    error ZeroHash();
    error UriTooLong();
    error UnknownTask();
    error NotTaskAgent();
    error DeliverableAlreadyAnchored(uint256 tokenId);
    error UnknownDeliverable();
    error NotTaskOwner();
    error AlreadyAccepted();
    error SignerKeyNotRegistered(address signer);
    error SignerKeyNotProven(address signer);
    error BadPqcSignature(address signer);
    error ERC721NonexistentToken(uint256 tokenId);

    constructor(address escrow_) {
        escrow = escrow_;
    }

    function deliverableMessage(bytes32 taskId, bytes32 contentHash, bytes32 sealedHash, string memory uri)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            "qorax:deliverable:v1", block.chainid, address(this), taskId, contentHash, sealedHash, keccak256(bytes(uri))
        );
    }

    function anchor(
        bytes32 taskId,
        bytes32 contentHash,
        bytes32 sealedHash,
        string calldata uri,
        bytes calldata agentSignature
    ) external returns (uint256 tokenId) {
        if (contentHash == bytes32(0)) revert ZeroHash();
        if (bytes(uri).length > MAX_URI) revert UriTooLong();
        (address owner, address agent,,,,,,) = ITaskEscrowTasks(escrow).tasks(taskId);
        if (owner == address(0)) revert UnknownTask();
        if (msg.sender != agent) revert NotTaskAgent();
        uint256 existing = tokenOf[taskId][contentHash];
        if (existing != 0) revert DeliverableAlreadyAnchored(existing);
        _requireSignature(agent, deliverableMessage(taskId, contentHash, sealedHash, uri), agentSignature);

        tokenId = ++totalMinted;
        tokenOf[taskId][contentHash] = tokenId;
        Deliverable storage d = _deliverables[tokenId];
        d.taskId = taskId;
        d.contentHash = contentHash;
        d.sealedHash = sealedHash;
        d.agent = agent;
        d.owner = owner;
        d.anchoredAt = uint64(block.timestamp);
        d.uri = uri;
        _owners[tokenId] = owner;
        balanceOf[owner] += 1;
        emit Transfer(address(0), owner, tokenId);
        emit DeliverableAnchored(taskId, tokenId, contentHash, sealedHash, uri);
    }

    /// The agent's ML-DSA-87 key comes from the chain's registry, never from the caller.
    function _requireSignature(address signer, bytes memory message, bytes calldata signature) internal view {
        (bool registered,, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(signer);
        if (!registered || pubkey.length == 0) revert SignerKeyNotRegistered(signer);
        if (!proven) revert SignerKeyNotProven(signer);
        if (!PQC_VERIFY.pqcVerify(pubkey, signature, message)) revert BadPqcSignature(signer);
    }

    function accept(uint256 tokenId) external {
        Deliverable storage d = _deliverables[tokenId];
        if (d.anchoredAt == 0) revert UnknownDeliverable();
        if (msg.sender != d.owner) revert NotTaskOwner();
        if (d.accepted) revert AlreadyAccepted();
        d.accepted = true;
        d.acceptedAt = uint64(block.timestamp);
        emit DeliverableAccepted(d.taskId, tokenId, msg.sender);
    }

    function deliverables(uint256 tokenId) external view returns (Deliverable memory) {
        if (_deliverables[tokenId].anchoredAt == 0) revert UnknownDeliverable();
        return _deliverables[tokenId];
    }

    function ownerOf(uint256 tokenId) external view returns (address owner) {
        owner = _owners[tokenId];
        if (owner == address(0)) revert ERC721NonexistentToken(tokenId);
    }
}
