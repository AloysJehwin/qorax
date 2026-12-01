// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ITaskEscrow} from "./interfaces/ITaskEscrow.sol";
import {PqcAuth} from "./registry/PqcAuth.sol";

/// @title DeliverableRegistry
/// @notice One ERC-721 token per delivered artifact, minted to the task owner.
///
/// Only the task's agent (as TaskEscrow records it) can anchor a deliverable, and only with
/// its ML-DSA-87 signature over deliverableMessage(...), checked on chain with pqcVerify
/// against the agent's key from the chain's PQC registry, the same way TaskEscrow checks
/// gateway receipts. The token records the plaintext content hash, the hash of the sealed
/// (encrypted) copy and where it is stored. The owner then accepts it.
contract DeliverableRegistry is ERC721 {
    uint256 public constant MAX_URI = 512;

    struct Deliverable {
        bytes32 taskId;
        bytes32 contentHash;
        bytes32 sealedHash;
        address agent;
        /// The task owner the token was minted to (the one who can accept it).
        address owner;
        uint64 anchoredAt;
        uint64 acceptedAt;
        bool accepted;
        string uri;
    }

    ITaskEscrow public immutable escrow;
    uint256 public totalMinted;
    mapping(uint256 tokenId => Deliverable) internal _deliverables;
    /// tokenId of a (task, content) pair, 0 when not anchored.
    mapping(bytes32 taskId => mapping(bytes32 contentHash => uint256)) public tokenOf;

    event DeliverableAnchored(
        bytes32 indexed taskId, uint256 indexed tokenId, bytes32 contentHash, bytes32 sealedHash, string uri
    );
    event DeliverableAccepted(bytes32 indexed taskId, uint256 indexed tokenId, address indexed owner);

    error ZeroAddress();
    error ZeroHash();
    error UriTooLong();
    error UnknownTask();
    error NotTaskAgent();
    error DeliverableAlreadyAnchored(uint256 tokenId);
    error UnknownDeliverable();
    error NotTaskOwner();
    error AlreadyAccepted();

    constructor(ITaskEscrow escrow_) ERC721("Qorax Deliverable", "QDLV") {
        if (address(escrow_) == address(0)) revert ZeroAddress();
        escrow = escrow_;
    }

    /// @notice The exact bytes the agent signs (ML-DSA-87): bound to this chain, this
    /// contract, the task and every field.
    function deliverableMessage(bytes32 taskId, bytes32 contentHash, bytes32 sealedHash, string memory uri)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            "qorax:deliverable:v1", block.chainid, address(this), taskId, contentHash, sealedHash, keccak256(bytes(uri))
        );
    }

    /// @notice The task's agent anchors a deliverable; the token goes to the task owner.
    function anchor(
        bytes32 taskId,
        bytes32 contentHash,
        bytes32 sealedHash,
        string calldata uri,
        bytes calldata agentSignature
    ) external returns (uint256 tokenId) {
        if (contentHash == bytes32(0)) revert ZeroHash();
        if (bytes(uri).length > MAX_URI) revert UriTooLong();
        (address owner, address agent,,,,,,) = escrow.tasks(taskId);
        if (owner == address(0)) revert UnknownTask();
        if (msg.sender != agent) revert NotTaskAgent();
        uint256 existing = tokenOf[taskId][contentHash];
        if (existing != 0) revert DeliverableAlreadyAnchored(existing);

        PqcAuth.requireSignature(agent, deliverableMessage(taskId, contentHash, sealedHash, uri), agentSignature);

        tokenId = ++totalMinted;
        tokenOf[taskId][contentHash] = tokenId;
        _deliverables[tokenId] = Deliverable({
            taskId: taskId,
            contentHash: contentHash,
            sealedHash: sealedHash,
            agent: agent,
            owner: owner,
            anchoredAt: uint64(block.timestamp),
            acceptedAt: 0,
            accepted: false,
            uri: uri
        });
        _mint(owner, tokenId);
        emit DeliverableAnchored(taskId, tokenId, contentHash, sealedHash, uri);
    }

    /// @notice The task owner signs off on a deliverable.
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

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        return _deliverables[tokenId].uri;
    }
}
