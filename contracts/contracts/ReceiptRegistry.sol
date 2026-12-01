// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ITaskEscrow} from "./interfaces/ITaskEscrow.sol";
import {PqcAuth} from "./registry/PqcAuth.sol";

/// @title ReceiptRegistry
/// @notice Anchors usage-receipt commitments for calls that do not settle through TaskEscrow
/// (for example x402 pay-per-call). Only a commitment goes on chain, never the request or
/// the result. Each receipt id is anchored once, and an id TaskEscrow already settled is
/// refused, so one receipt cannot back two settlements.
///
/// Two ways in:
///  - anchor: the sender is the signer (its EVM transaction is the attestation);
///  - anchorBatch: one ML-DSA-87 signature over a whole batch, verified on chain with
///    pqcVerify against the signer's registered key. Anyone may relay it.
contract ReceiptRegistry {
    uint256 public constant MAX_BATCH = 256;

    struct Anchor {
        bytes32 commitment;
        address signer;
        uint64 anchoredAt;
        /// Zero for a single anchor; the batch root for a PQC-signed batch.
        bytes32 batchRoot;
    }

    ITaskEscrow public immutable escrow;
    mapping(bytes32 receiptId => Anchor) internal _anchors;
    uint256 public anchoredCount;

    event ReceiptAnchored(bytes32 indexed receiptId, address indexed signer, bytes32 commitment, bytes32 batchRoot);
    event BatchAnchored(bytes32 indexed batchRoot, address indexed signer, uint256 count);

    error ZeroAddress();
    error ZeroCommitment();
    error EmptyBatch();
    error BatchTooLarge();
    error LengthMismatch();
    error ReceiptAlreadyAnchored(bytes32 receiptId);
    error ReceiptSettledInEscrow(bytes32 receiptId);
    error UnknownReceipt();

    constructor(ITaskEscrow escrow_) {
        if (address(escrow_) == address(0)) revert ZeroAddress();
        escrow = escrow_;
    }

    /// @notice keccak256 over both lists: what a batch signature commits to.
    function batchRoot(bytes32[] memory receiptIds, bytes32[] memory commitments) public pure returns (bytes32) {
        return keccak256(abi.encode(receiptIds, commitments));
    }

    /// @notice The exact bytes the signer signs (ML-DSA-87) for a batch: bound to this chain,
    /// this contract and the signer.
    function batchMessage(address signer, bytes32 root) public view returns (bytes memory) {
        return abi.encodePacked("qorax:receipt-batch:v1", block.chainid, address(this), signer, root);
    }

    /// @notice Anchor one commitment; the caller is recorded as its signer.
    function anchor(bytes32 receiptId, bytes32 commitment) external {
        _anchor(receiptId, commitment, msg.sender, bytes32(0));
    }

    /// @notice Anchor a batch signed once by `signer`'s ML-DSA-87 key. All or nothing.
    function anchorBatch(
        address signer,
        bytes32[] calldata receiptIds,
        bytes32[] calldata commitments,
        bytes calldata signature
    ) external returns (bytes32 root) {
        uint256 n = receiptIds.length;
        if (n == 0) revert EmptyBatch();
        if (n > MAX_BATCH) revert BatchTooLarge();
        if (commitments.length != n) revert LengthMismatch();
        if (signer == address(0)) revert ZeroAddress();
        root = batchRoot(receiptIds, commitments);
        PqcAuth.requireSignature(signer, batchMessage(signer, root), signature);
        for (uint256 i = 0; i < n; i++) {
            _anchor(receiptIds[i], commitments[i], signer, root);
        }
        emit BatchAnchored(root, signer, n);
    }

    function _anchor(bytes32 receiptId, bytes32 commitment, address signer, bytes32 root) internal {
        if (commitment == bytes32(0)) revert ZeroCommitment();
        if (_anchors[receiptId].anchoredAt != 0) revert ReceiptAlreadyAnchored(receiptId);
        if (escrow.receiptSettled(receiptId)) revert ReceiptSettledInEscrow(receiptId);
        _anchors[receiptId] =
            Anchor({commitment: commitment, signer: signer, anchoredAt: uint64(block.timestamp), batchRoot: root});
        anchoredCount += 1;
        emit ReceiptAnchored(receiptId, signer, commitment, root);
    }

    function isAnchored(bytes32 receiptId) external view returns (bool) {
        return _anchors[receiptId].anchoredAt != 0;
    }

    function getAnchor(bytes32 receiptId) external view returns (Anchor memory) {
        if (_anchors[receiptId].anchoredAt == 0) revert UnknownReceipt();
        return _anchors[receiptId];
    }

    /// @notice True when `receiptId` is anchored with exactly this commitment (a tampered
    /// receipt recomputes to a different commitment and fails here).
    function verifyCommitment(bytes32 receiptId, bytes32 commitment) external view returns (bool) {
        Anchor storage a = _anchors[receiptId];
        return a.anchoredAt != 0 && a.commitment == commitment;
    }
}
