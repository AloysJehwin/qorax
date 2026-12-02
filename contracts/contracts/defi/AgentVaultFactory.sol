// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AgentVault} from "./AgentVault.sol";
import {QoreOracle} from "./QoreOracle.sol";

/// @title AgentVaultFactory
/// @notice Deploys one AgentVault per call, owned by the caller and bound to this factory's
/// QoreOracle, and keeps the list per owner so wallets and UIs can find them.
contract AgentVaultFactory {
    QoreOracle public immutable oracle;
    address[] public allVaults;
    mapping(address owner => address[]) internal _vaultsOf;

    event VaultCreated(address indexed owner, address indexed vault, uint256 index);

    constructor(QoreOracle oracle_) {
        oracle = oracle_;
    }

    function createVault() external returns (address vault) {
        vault = address(new AgentVault(msg.sender, oracle));
        _vaultsOf[msg.sender].push(vault);
        allVaults.push(vault);
        emit VaultCreated(msg.sender, vault, allVaults.length - 1);
    }

    function vaultsOf(address owner) external view returns (address[] memory) {
        return _vaultsOf[owner];
    }

    function vaultCount() external view returns (uint256) {
        return allVaults.length;
    }
}
