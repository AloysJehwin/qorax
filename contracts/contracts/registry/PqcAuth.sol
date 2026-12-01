// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IQorePQC} from "../interfaces/IQorePQC.sol";

/// The signer has no ML-DSA-87 key registered on chain.
error SignerKeyNotRegistered(address signer);
/// The signer registered a key without proof of possession.
error SignerKeyNotProven(address signer);
/// pqcVerify rejected the ML-DSA-87 signature.
error BadPqcSignature(address signer);

/// @title PqcAuth
/// @notice ML-DSA-87 checks shared by the Qorax registries, done the way TaskEscrow checks
/// gateway receipts: the public key always comes from the chain's own registry
/// (pqcKeyStatus at 0x...0a02), never from the caller, and the signature is checked by
/// the pqcVerify precompile (0x...0a01). An inactive precompile returns no data, which
/// makes the call revert, so every check fails closed.
library PqcAuth {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    /// @dev The proven ML-DSA-87 public key `account` registered on chain.
    function keyOf(address account) internal view returns (bytes memory pubkey) {
        (bool registered,, bytes memory key, bool proven) = PQC_KEYS.pqcKeyStatus(account);
        if (!registered || key.length == 0) revert SignerKeyNotRegistered(account);
        if (!proven) revert SignerKeyNotProven(account);
        return key;
    }

    /// @dev keccak256 of the key `account` registered on chain: the reference identities store.
    function keyRef(address account) internal view returns (bytes32) {
        return keccak256(keyOf(account));
    }

    /// @dev Revert unless `signature` is `signer`'s ML-DSA-87 signature over `message`.
    /// Returns the reference of the key that verified it.
    function requireSignature(address signer, bytes memory message, bytes calldata signature)
        internal
        view
        returns (bytes32 ref)
    {
        bytes memory key = keyOf(signer);
        if (!PQC_VERIFY.pqcVerify(key, signature, message)) revert BadPqcSignature(signer);
        return keccak256(key);
    }
}
