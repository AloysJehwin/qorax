// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// Local stand-in for QoreChain's PQC precompiles, installed at 0x...0a01 and 0x...0a02
/// with hardhat_setCode in tests. The real ML-DSA-87 verification only exists on chain;
/// here a "signature" is keccak256(pubkey ++ message), so tests can produce valid and
/// forged signatures deterministically. Never deploy this.
contract MockQorePQC {
    mapping(address => bytes) internal keys;
    mapping(address => bool) internal proven;

    function setKey(address account, bytes calldata pubkey, bool possessionProven) external {
        keys[account] = pubkey;
        proven[account] = possessionProven;
    }

    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven)
    {
        pubkey = keys[account];
        return (pubkey.length > 0, 1, pubkey, proven[account]);
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        pure
        returns (bool valid)
    {
        return signature.length == 32 && bytes32(signature) == keccak256(abi.encodePacked(pubkey, message));
    }
}
