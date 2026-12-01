// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {PqcAuth} from "./registry/PqcAuth.sol";

interface IAgentRegistryView {
    function providerInfo(uint256 agentId)
        external
        view
        returns (address owner, address evmAddress, bytes32 mldsaKeyRef, bool active, string memory qorAddress);
}

/// @title CapabilityRegistry
/// @notice Versioned, provider-signed capability manifests with their x402 payment terms.
///
/// A provider (an identity in AgentRegistry) publishes a capability version by sending the
/// canonical manifest JSON, its price in wei and the hash of its x402 terms, together with
/// an ML-DSA-87 signature over publishMessage(...). The contract hashes the manifest itself
/// (sha-256), reads the provider's key from the chain's PQC registry and checks the
/// signature with pqcVerify, so a tampered manifest, price or terms cannot be published in
/// the provider's name. Each (capabilityId, version) is written once and never changes:
/// callers pin a version and its manifest hash. A version can later be deprecated or
/// revoked, and a revoked version is no longer usable.
///
/// The first provider to publish a capabilityId owns it: later versions must come from the
/// same provider identity.
contract CapabilityRegistry {
    enum Status {
        None,
        Active,
        Deprecated,
        Revoked
    }

    struct PublishInput {
        string capabilityId;
        string version;
        uint256 providerAgentId;
        uint256 priceWei;
        /// sha-256 of the canonical JSON of the manifest's x402 terms.
        bytes32 x402TermsHash;
        /// The canonical manifest JSON (UTF-8, keys sorted). Stored as is.
        bytes manifest;
    }

    struct CapabilityVersion {
        string capabilityId;
        string version;
        /// sha-256 of `manifest`, computed on chain.
        bytes32 manifestHash;
        bytes32 x402TermsHash;
        uint256 priceWei;
        uint256 providerAgentId;
        /// The provider's qor1 address, copied from its identity.
        string providerId;
        uint64 publishedAt;
        Status status;
        bytes manifest;
    }

    struct CapabilityInfo {
        string capabilityId;
        uint256 providerAgentId;
        /// Version key of the latest usable version (zero when none).
        bytes32 latest;
        uint256 versionCount;
    }

    struct Capability {
        string capabilityId;
        uint256 providerAgentId;
        bytes32 latest;
        bytes32[] versionKeys;
    }

    uint256 public constant MAX_ID = 64;
    uint256 public constant MAX_VERSION = 32;
    uint256 public constant MAX_MANIFEST = 8192;

    IAgentRegistryView public immutable agents;

    mapping(bytes32 versionKey => CapabilityVersion) internal _versions;
    mapping(bytes32 capabilityKey => Capability) internal _capabilities;
    bytes32[] internal _capabilityKeys;
    /// Which version a manifest hash was published as (a manifest is published once).
    mapping(bytes32 manifestHash => bytes32) public versionKeyOfManifest;

    event CapabilityPublished(
        bytes32 indexed capabilityKey,
        bytes32 indexed versionKey,
        uint256 indexed providerAgentId,
        string capabilityId,
        string version,
        bytes32 manifestHash,
        uint256 priceWei,
        bytes32 x402TermsHash
    );
    event VersionDeprecated(bytes32 indexed capabilityKey, bytes32 indexed versionKey, string reason);
    event VersionRevoked(bytes32 indexed capabilityKey, bytes32 indexed versionKey, string reason);
    event LatestVersionSet(bytes32 indexed capabilityKey, bytes32 indexed versionKey);

    error ZeroAddress();
    error BadCapabilityId();
    error BadVersion();
    error BadManifest();
    error ProviderInactive();
    error NotProvider();
    error CapabilityOwnedByAnotherProvider(uint256 ownerAgentId);
    error VersionAlreadyPublished();
    error ManifestAlreadyPublished();
    error ProviderKeyRotated();
    error UnknownVersion();
    error VersionNotActive();

    constructor(IAgentRegistryView agents_) {
        if (address(agents_) == address(0)) revert ZeroAddress();
        agents = agents_;
    }

    function capabilityKey(string memory capabilityId) public pure returns (bytes32) {
        return keccak256(bytes(capabilityId));
    }

    /// @notice The id of one capability version, shared with PolicyManager grants.
    function versionKey(string memory capabilityId, string memory version) public pure returns (bytes32) {
        return keccak256(abi.encode(capabilityId, version));
    }

    /// @notice The exact bytes the provider signs (ML-DSA-87) to publish a version. Bound to
    /// this chain and this registry, so a publish signature cannot be replayed elsewhere.
    function publishMessage(
        uint256 providerAgentId,
        string memory capabilityId,
        string memory version,
        bytes32 manifestHash,
        uint256 priceWei,
        bytes32 x402TermsHash
    ) public view returns (bytes memory) {
        return abi.encodePacked(
            "qorax:capability:publish:v1",
            block.chainid,
            address(this),
            providerAgentId,
            keccak256(bytes(capabilityId)),
            keccak256(bytes(version)),
            manifestHash,
            priceWei,
            x402TermsHash
        );
    }

    /// @notice Publish a new version. Callable by the provider's address or its identity
    /// owner; either way the provider's own ML-DSA-87 signature is required.
    function publish(PublishInput calldata p, bytes calldata providerSignature) external returns (bytes32 vk) {
        uint256 idLen = bytes(p.capabilityId).length;
        if (idLen == 0 || idLen > MAX_ID) revert BadCapabilityId();
        uint256 vLen = bytes(p.version).length;
        if (vLen == 0 || vLen > MAX_VERSION) revert BadVersion();
        if (p.manifest.length == 0 || p.manifest.length > MAX_MANIFEST) revert BadManifest();

        bytes32 ck = keccak256(bytes(p.capabilityId));
        vk = versionKey(p.capabilityId, p.version);
        Capability storage cap = _capabilities[ck];
        if (cap.providerAgentId != 0 && cap.providerAgentId != p.providerAgentId) {
            revert CapabilityOwnedByAnotherProvider(cap.providerAgentId);
        }
        if (_versions[vk].status != Status.None) revert VersionAlreadyPublished();
        bytes32 manifestHash = sha256(p.manifest);
        if (versionKeyOfManifest[manifestHash] != bytes32(0)) revert ManifestAlreadyPublished();

        string memory providerId = _checkProvider(p, manifestHash, providerSignature);
        _storeVersion(p, vk, manifestHash, providerId);

        if (cap.providerAgentId == 0) {
            cap.providerAgentId = p.providerAgentId;
            cap.capabilityId = p.capabilityId;
            _capabilityKeys.push(ck);
        }
        cap.versionKeys.push(vk);
        cap.latest = vk;
        _emitPublished(ck, vk);
        emit LatestVersionSet(ck, vk);
    }

    function _storeVersion(PublishInput calldata p, bytes32 vk, bytes32 manifestHash, string memory providerId)
        internal
    {
        CapabilityVersion storage v = _versions[vk];
        v.capabilityId = p.capabilityId;
        v.version = p.version;
        v.manifestHash = manifestHash;
        v.x402TermsHash = p.x402TermsHash;
        v.priceWei = p.priceWei;
        v.providerAgentId = p.providerAgentId;
        v.providerId = providerId;
        v.publishedAt = uint64(block.timestamp);
        v.status = Status.Active;
        v.manifest = p.manifest;
        versionKeyOfManifest[manifestHash] = vk;
    }

    function _emitPublished(bytes32 ck, bytes32 vk) internal {
        CapabilityVersion storage v = _versions[vk];
        emit CapabilityPublished(
            ck, vk, v.providerAgentId, v.capabilityId, v.version, v.manifestHash, v.priceWei, v.x402TermsHash
        );
    }

    function _checkProvider(PublishInput calldata p, bytes32 manifestHash, bytes calldata signature)
        internal
        view
        returns (string memory providerId)
    {
        (address owner, address evmAddress, bytes32 keyRef, bool active, string memory qor) =
            agents.providerInfo(p.providerAgentId);
        if (!active) revert ProviderInactive();
        if (msg.sender != evmAddress && msg.sender != owner) revert NotProvider();
        // The key that verifies must be the one the identity was registered with.
        if (PqcAuth.requireSignature(evmAddress, _messageFor(p, manifestHash), signature) != keyRef) {
            revert ProviderKeyRotated();
        }
        return qor;
    }

    function _messageFor(PublishInput calldata p, bytes32 manifestHash) internal view returns (bytes memory) {
        return publishMessage(p.providerAgentId, p.capabilityId, p.version, manifestHash, p.priceWei, p.x402TermsHash);
    }

    /// @notice Discourage a version without breaking callers pinned to it.
    function deprecateVersion(string calldata capabilityId, string calldata version, string calldata reason) external {
        (bytes32 ck, bytes32 vk) = _controlledVersion(capabilityId, version);
        CapabilityVersion storage v = _versions[vk];
        if (v.status != Status.Active) revert VersionNotActive();
        v.status = Status.Deprecated;
        emit VersionDeprecated(ck, vk, reason);
    }

    /// @notice Withdraw a version for good: it is no longer usable for new sessions.
    function revokeVersion(string calldata capabilityId, string calldata version, string calldata reason) external {
        (bytes32 ck, bytes32 vk) = _controlledVersion(capabilityId, version);
        CapabilityVersion storage v = _versions[vk];
        if (v.status == Status.Revoked) revert VersionNotActive();
        v.status = Status.Revoked;
        emit VersionRevoked(ck, vk, reason);
        if (_capabilities[ck].latest == vk) {
            _capabilities[ck].latest = bytes32(0);
            emit LatestVersionSet(ck, bytes32(0));
        }
    }

    /// @notice Point "latest" at an active version (e.g. roll back after a revocation).
    function setLatest(string calldata capabilityId, string calldata version) external {
        (bytes32 ck, bytes32 vk) = _controlledVersion(capabilityId, version);
        if (_versions[vk].status != Status.Active) revert VersionNotActive();
        _capabilities[ck].latest = vk;
        emit LatestVersionSet(ck, vk);
    }

    function _controlledVersion(string calldata capabilityId, string calldata version)
        internal
        view
        returns (bytes32 ck, bytes32 vk)
    {
        ck = keccak256(bytes(capabilityId));
        vk = versionKey(capabilityId, version);
        if (_versions[vk].status == Status.None) revert UnknownVersion();
        (address owner, address evmAddress,,,) = agents.providerInfo(_capabilities[ck].providerAgentId);
        if (msg.sender != evmAddress && msg.sender != owner) revert NotProvider();
    }

    // ------------------------------------------------------------------ views

    function getVersion(string calldata capabilityId, string calldata version)
        external
        view
        returns (CapabilityVersion memory)
    {
        return getVersionByKey(versionKey(capabilityId, version));
    }

    function getVersionByKey(bytes32 vk) public view returns (CapabilityVersion memory) {
        if (_versions[vk].status == Status.None) revert UnknownVersion();
        return _versions[vk];
    }

    /// @notice The latest usable version of a capability ("" when none).
    function latestVersion(string calldata capabilityId) external view returns (string memory version, bytes32 vk) {
        vk = _capabilities[keccak256(bytes(capabilityId))].latest;
        if (vk != bytes32(0)) version = _versions[vk].version;
    }

    /// @notice Pinned use: the version exists, is not revoked, its manifest hash is the one
    /// the caller expects and its provider identity is still active.
    function isUsable(bytes32 vk) public view returns (bool) {
        CapabilityVersion storage v = _versions[vk];
        if (v.status != Status.Active && v.status != Status.Deprecated) return false;
        (,,, bool active,) = agents.providerInfo(v.providerAgentId);
        return active;
    }

    function isPinned(string calldata capabilityId, string calldata version, bytes32 manifestHash)
        external
        view
        returns (bool)
    {
        bytes32 vk = versionKey(capabilityId, version);
        return _versions[vk].manifestHash == manifestHash && isUsable(vk);
    }

    function capabilityCount() external view returns (uint256) {
        return _capabilityKeys.length;
    }

    function capabilityAt(uint256 index) external view returns (CapabilityInfo memory) {
        return _info(_capabilityKeys[index]);
    }

    function getCapability(string calldata capabilityId) external view returns (CapabilityInfo memory) {
        return _info(keccak256(bytes(capabilityId)));
    }

    function versionKeysOf(string calldata capabilityId) external view returns (bytes32[] memory) {
        return _capabilities[keccak256(bytes(capabilityId))].versionKeys;
    }

    function _info(bytes32 ck) internal view returns (CapabilityInfo memory) {
        Capability storage c = _capabilities[ck];
        return CapabilityInfo(c.capabilityId, c.providerAgentId, c.latest, c.versionKeys.length);
    }
}
