// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title DeliverableData
/// @notice On-chain data availability for sealed Qorax deliverables. The sealed bytes travel
/// only as calldata (nothing is stored but an index): the contract hashes them with the
/// sha256 precompile and records, under that hash, the block that first carried them.
///
/// Anyone can fetch a deliverable back with no event index and no server: read
/// postedAt(sealedHash) from current state, read that block's transactions, take the post()
/// whose bytes hash to sealedHash. DeliverableRegistry anchors the same sha256, so a reader
/// checks what it fetched against the token. The bytes are QoreSeal envelopes (ML-KEM-1024 +
/// X25519, AES-256-GCM): public, but only the owner's key opens them.
///
/// Because the index is keyed by the content's own hash, computed here, nobody can claim a
/// hash for other bytes: posting garbage only indexes the garbage's own hash.
contract DeliverableData {
    /// @notice sha256 of posted bytes => the block that first carried them (0: never posted).
    mapping(bytes32 sha256Hash => uint256 blockNumber) public postedAt;

    event Posted(bytes32 indexed sha256Hash, address indexed poster, uint256 size);

    error Empty();

    /// @notice Publish bytes as calldata and index them by their sha256. Posting the same
    /// bytes again keeps the first block.
    function post(bytes calldata data) external returns (bytes32 sha256Hash) {
        if (data.length == 0) revert Empty();
        sha256Hash = sha256(data);
        if (postedAt[sha256Hash] == 0) postedAt[sha256Hash] = block.number;
        emit Posted(sha256Hash, msg.sender, data.length);
    }
}
