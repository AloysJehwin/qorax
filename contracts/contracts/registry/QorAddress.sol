// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title QorAddress
/// @notice The qor1 (bech32, hrp "qor") form of an EVM address. On QoreChain an
/// eth_secp256k1 account has one 20-byte address with two spellings, 0x... and qor1..., so
/// a contract can derive the qor1 form itself instead of trusting a caller's string.
library QorAddress {
    bytes internal constant CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

    function _step(uint256 chk, uint256 v) private pure returns (uint256) {
        uint256 b = chk >> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ v;
        if (b & 1 != 0) chk ^= 0x3b6a57b2;
        if (b & 2 != 0) chk ^= 0x26508e6d;
        if (b & 4 != 0) chk ^= 0x1ea119fa;
        if (b & 8 != 0) chk ^= 0x3d4233dd;
        if (b & 16 != 0) chk ^= 0x2a1462b3;
        return chk;
    }

    /// @dev bech32("qor", address): "qor1" + 32 data characters + 6 checksum characters.
    function encode(address account) internal pure returns (string memory) {
        bytes memory hrp = "qor";
        uint256 chk = 1;
        for (uint256 i = 0; i < 3; i++) chk = _step(chk, uint8(hrp[i]) >> 5);
        chk = _step(chk, 0);
        for (uint256 i = 0; i < 3; i++) chk = _step(chk, uint8(hrp[i]) & 31);

        bytes memory out = new bytes(42);
        out[0] = "q";
        out[1] = "o";
        out[2] = "r";
        out[3] = "1";
        uint256 v = uint160(account);
        for (uint256 i = 0; i < 32; i++) {
            uint256 d = (v >> (155 - 5 * i)) & 31;
            chk = _step(chk, d);
            out[4 + i] = CHARSET[d];
        }
        for (uint256 i = 0; i < 6; i++) chk = _step(chk, 0);
        chk ^= 1;
        for (uint256 i = 0; i < 6; i++) out[36 + i] = CHARSET[(chk >> (5 * (5 - i))) & 31];
        return string(out);
    }
}
