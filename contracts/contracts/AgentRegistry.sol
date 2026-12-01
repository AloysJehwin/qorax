// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ITaskEscrow} from "./interfaces/ITaskEscrow.sol";
import {PqcAuth} from "./registry/PqcAuth.sol";
import {QorAddress} from "./registry/QorAddress.sol";

/// @title AgentRegistry
/// @notice ERC-8004-style registry for post-quantum agents and providers, in three parts:
///
///  - Identity: who an agent is (its 0x address and the qor1 spelling of the same account,
///    derived and checked on chain), who controls the entry, which
///    ML-DSA-87 key the chain holds for it (by reference), an optional ML-KEM-1024 key for
///    sealed delivery, its endpoint and a metadata hash. Registering someone else's
///    address needs that address's ML-DSA-87 consent, checked on chain with pqcVerify.
///  - Reputation: only a client that actually paid can rate. The proof is a usage receipt
///    TaskEscrow already settled, from a task the caller owns, re-verified here with the
///    gateway's ML-DSA-87 key. One rating per paid receipt.
///  - Validation: an agent asks a named validator to check one capability version
///    (by manifest hash); only that validator can answer, with a 0-100 score.
///
/// A registry entry establishes provenance, not quality or safety.
contract AgentRegistry {
    ITaskEscrow public immutable escrow;

    uint256 public constant MAX_STRING = 256;
    /// ML-KEM-1024 public keys are 1,568 bytes; hybrid encodings add a little.
    uint256 public constant MAX_MLKEM_KEY = 4096;

    struct IdentityInput {
        /// bech32 qor1 address of the same account as evmAddress: must equal qorAddressOf(evmAddress).
        string qorAddress;
        address evmAddress;
        /// Optional ML-KEM-1024 public key for sealed delivery (empty for none).
        bytes mlkemPublicKey;
        /// Where the agent or provider is reached, e.g. its gateway URL.
        string endpoint;
        /// Hash of an off-chain metadata document (empty allowed).
        bytes32 metadataHash;
    }

    struct Identity {
        uint256 agentId;
        address owner;
        string qorAddress;
        address evmAddress;
        /// keccak256 of the ML-DSA-87 public key pqcKeyStatus(evmAddress) returned when the
        /// entry was registered or last refreshed: a rotated key shows as a mismatch.
        bytes32 mldsaKeyRef;
        bytes mlkemPublicKey;
        string endpoint;
        bytes32 metadataHash;
        uint64 registeredAt;
        uint64 updatedAt;
        bool revoked;
    }

    /// A settled TaskEscrow receipt: the same fields the gateway signed for TaskEscrow.charge.
    struct PaymentProof {
        bytes32 taskId;
        bytes32 receiptId;
        address provider;
        uint256 amount;
        bytes32 resultHash;
        bytes gatewaySignature;
    }

    struct Feedback {
        address client;
        uint8 score;
        bool revoked;
        uint64 createdAt;
        bytes32 tag;
        bytes32 taskId;
        bytes32 receiptId;
        bytes32 contentHash;
        string uri;
    }

    struct Validation {
        uint256 agentId;
        address validator;
        address requester;
        bytes32 manifestHash;
        uint8 response;
        bool responded;
        uint64 requestedAt;
        uint64 respondedAt;
        bytes32 responseHash;
        bytes32 tag;
        string requestUri;
        string responseUri;
    }

    /// Number of identities ever registered; agentIds run from 1 to identityCount.
    uint256 public identityCount;
    mapping(uint256 agentId => Identity) internal _identities;
    /// The live identity of an EVM address (0 when none or revoked).
    mapping(address evmAddress => uint256) public agentIdOf;
    mapping(bytes32 qorHash => uint256) internal _agentIdOfQor;
    /// Bumped on every registration of the address, so a consent signature is single-use.
    mapping(address evmAddress => uint256) public registrationNonce;

    mapping(uint256 agentId => Feedback[]) internal _feedback;
    mapping(uint256 agentId => uint256) public feedbackScoreSum;
    mapping(uint256 agentId => uint256) public feedbackActiveCount;
    mapping(bytes32 receiptId => bool) public feedbackForReceipt;

    mapping(bytes32 requestHash => Validation) internal _validations;
    mapping(bytes32 manifestHash => bytes32[]) internal _validationsOf;

    event IdentityRegistered(
        uint256 indexed agentId,
        address indexed owner,
        address indexed evmAddress,
        string qorAddress,
        string endpoint,
        bytes32 mldsaKeyRef,
        bytes32 mlkemKeyHash,
        bytes32 metadataHash
    );
    event IdentityUpdated(
        uint256 indexed agentId, string endpoint, bytes32 mldsaKeyRef, bytes32 mlkemKeyHash, bytes32 metadataHash
    );
    event IdentityRevoked(uint256 indexed agentId, address indexed by);
    event FeedbackGiven(
        uint256 indexed agentId,
        address indexed client,
        bytes32 indexed receiptId,
        uint256 index,
        uint8 score,
        bytes32 tag,
        bytes32 taskId,
        string uri,
        bytes32 contentHash
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed client, uint256 index);
    event ValidationRequested(
        bytes32 indexed requestHash,
        uint256 indexed agentId,
        address indexed validator,
        bytes32 manifestHash,
        string requestUri
    );
    event ValidationResponded(
        bytes32 indexed requestHash,
        uint256 indexed agentId,
        address indexed validator,
        bytes32 manifestHash,
        uint8 response,
        string responseUri,
        bytes32 responseHash,
        bytes32 tag
    );

    error ZeroAddress();
    error ZeroHash();
    error FieldTooLong();
    error AlreadyRegistered(address evmAddress);
    error QorAddressTaken();
    error QorAddressMismatch(string expected);
    error UnknownAgent();
    error IdentityIsRevoked();
    error NotAuthorized();
    error ScoreOutOfRange();
    error UnknownTask();
    error NotTaskOwner();
    error ReceiptNotSettled();
    error AgentNotPartOfTask();
    error FeedbackAlreadyGiven();
    error UnknownFeedback();
    error ValidationExists();
    error UnknownValidation();
    error NotValidator();

    constructor(ITaskEscrow escrow_) {
        if (address(escrow_) == address(0)) revert ZeroAddress();
        escrow = escrow_;
    }

    // ---------------------------------------------------------------- identity

    /// @notice The bytes evmAddress signs (ML-DSA-87) to consent to `owner` registering it.
    /// Bound to this chain, this contract, the owner, every field and a per-address nonce.
    function registrationMessage(address owner, IdentityInput memory input) public view returns (bytes memory) {
        return abi.encodePacked(
            "qorax:agent-identity:v1",
            block.chainid,
            address(this),
            owner,
            input.evmAddress,
            registrationNonce[input.evmAddress],
            keccak256(bytes(input.qorAddress)),
            keccak256(input.mlkemPublicKey),
            keccak256(bytes(input.endpoint)),
            input.metadataHash
        );
    }

    /// @notice Register an identity owned by the caller. The address's ML-DSA-87 key must be
    /// registered and proven on chain. Registering an address other than your own needs
    /// that address's signature over registrationMessage(caller, input).
    function register(IdentityInput calldata input, bytes calldata consentSignature) external returns (uint256 agentId) {
        if (input.evmAddress == address(0)) revert ZeroAddress();
        if (bytes(input.endpoint).length > MAX_STRING) revert FieldTooLong();
        // Derived, not trusted: nobody can claim another account's qor1 address.
        string memory expected = QorAddress.encode(input.evmAddress);
        if (keccak256(bytes(input.qorAddress)) != keccak256(bytes(expected))) revert QorAddressMismatch(expected);
        if (input.mlkemPublicKey.length > MAX_MLKEM_KEY) revert FieldTooLong();
        if (agentIdOf[input.evmAddress] != 0) revert AlreadyRegistered(input.evmAddress);
        bytes32 qorHash = keccak256(bytes(input.qorAddress));
        if (_agentIdOfQor[qorHash] != 0) revert QorAddressTaken();

        bytes32 keyRef = msg.sender == input.evmAddress
            ? PqcAuth.keyRef(input.evmAddress)
            : PqcAuth.requireSignature(input.evmAddress, registrationMessage(msg.sender, input), consentSignature);
        registrationNonce[input.evmAddress] += 1;

        agentId = ++identityCount;
        Identity storage id = _identities[agentId];
        id.agentId = agentId;
        id.owner = msg.sender;
        id.qorAddress = input.qorAddress;
        id.evmAddress = input.evmAddress;
        id.mldsaKeyRef = keyRef;
        id.mlkemPublicKey = input.mlkemPublicKey;
        id.endpoint = input.endpoint;
        id.metadataHash = input.metadataHash;
        id.registeredAt = uint64(block.timestamp);
        id.updatedAt = uint64(block.timestamp);
        agentIdOf[input.evmAddress] = agentId;
        _agentIdOfQor[qorHash] = agentId;
        _emitRegistered(id);
    }

    function _emitRegistered(Identity storage id) internal {
        emit IdentityRegistered(
            id.agentId,
            id.owner,
            id.evmAddress,
            id.qorAddress,
            id.endpoint,
            id.mldsaKeyRef,
            keccak256(id.mlkemPublicKey),
            id.metadataHash
        );
    }

    /// @notice Change the endpoint, ML-KEM key and metadata hash (owner or the address itself).
    /// Also refreshes the ML-DSA-87 key reference from the chain.
    function update(uint256 agentId, string calldata endpoint, bytes calldata mlkemPublicKey, bytes32 metadataHash)
        external
    {
        Identity storage id = _controlled(agentId);
        if (bytes(endpoint).length > MAX_STRING || mlkemPublicKey.length > MAX_MLKEM_KEY) revert FieldTooLong();
        id.endpoint = endpoint;
        id.mlkemPublicKey = mlkemPublicKey;
        id.metadataHash = metadataHash;
        _touch(id);
    }

    /// @notice Publish or replace only the ML-KEM-1024 key (owner or the address itself).
    function setMlkemPublicKey(uint256 agentId, bytes calldata mlkemPublicKey) external {
        Identity storage id = _controlled(agentId);
        if (mlkemPublicKey.length > MAX_MLKEM_KEY) revert FieldTooLong();
        id.mlkemPublicKey = mlkemPublicKey;
        _touch(id);
    }

    /// @notice Re-read the ML-DSA-87 key reference after the address rotated its key.
    /// Anyone may call: the value comes from the chain, not the caller.
    function refreshKeyRef(uint256 agentId) external {
        Identity storage id = _active(agentId);
        _touch(id);
    }

    /// @notice Retire the identity for good (owner or the address itself). The address can
    /// register again later, with a fresh consent.
    function revoke(uint256 agentId) external {
        Identity storage id = _controlled(agentId);
        id.revoked = true;
        id.updatedAt = uint64(block.timestamp);
        delete agentIdOf[id.evmAddress];
        delete _agentIdOfQor[keccak256(bytes(id.qorAddress))];
        emit IdentityRevoked(agentId, msg.sender);
    }

    function getIdentity(uint256 agentId) external view returns (Identity memory) {
        if (agentId == 0 || agentId > identityCount) revert UnknownAgent();
        return _identities[agentId];
    }

    /// @notice The qor1 spelling of an EVM address (bech32, hrp "qor").
    function qorAddressOf(address evmAddress) external pure returns (string memory) {
        return QorAddress.encode(evmAddress);
    }

    function agentIdOfQor(string calldata qorAddress) external view returns (uint256) {
        return _agentIdOfQor[keccak256(bytes(qorAddress))];
    }

    /// @notice The fields other registries need, without copying the ML-KEM key.
    function providerInfo(uint256 agentId)
        external
        view
        returns (address owner, address evmAddress, bytes32 mldsaKeyRef, bool active, string memory qorAddress)
    {
        if (agentId == 0 || agentId > identityCount) revert UnknownAgent();
        Identity storage id = _identities[agentId];
        return (id.owner, id.evmAddress, id.mldsaKeyRef, !id.revoked, id.qorAddress);
    }

    function isActive(uint256 agentId) external view returns (bool) {
        return agentId != 0 && agentId <= identityCount && !_identities[agentId].revoked;
    }

    function _active(uint256 agentId) internal view returns (Identity storage id) {
        if (agentId == 0 || agentId > identityCount) revert UnknownAgent();
        id = _identities[agentId];
        if (id.revoked) revert IdentityIsRevoked();
    }

    function _controlled(uint256 agentId) internal view returns (Identity storage id) {
        id = _active(agentId);
        if (msg.sender != id.owner && msg.sender != id.evmAddress) revert NotAuthorized();
    }

    function _touch(Identity storage id) internal {
        id.mldsaKeyRef = PqcAuth.keyRef(id.evmAddress);
        id.updatedAt = uint64(block.timestamp);
        emit IdentityUpdated(id.agentId, id.endpoint, id.mldsaKeyRef, keccak256(id.mlkemPublicKey), id.metadataHash);
    }

    // -------------------------------------------------------------- reputation

    /// @notice Rate an agent you paid. `proof` is a receipt TaskEscrow settled for a task you
    /// own; its gateway signature is checked again here with pqcVerify, which binds the
    /// receipt to that task and provider. The rated agent must be the task's agent, its
    /// gateway or the provider the receipt paid.
    function giveFeedback(
        uint256 agentId,
        uint8 score,
        bytes32 tag,
        string calldata uri,
        bytes32 contentHash,
        PaymentProof calldata proof
    ) external returns (uint256 index) {
        Identity storage id = _active(agentId);
        if (score > 100) revert ScoreOutOfRange();
        if (bytes(uri).length > MAX_STRING) revert FieldTooLong();
        if (feedbackForReceipt[proof.receiptId]) revert FeedbackAlreadyGiven();
        _checkPayment(id.evmAddress, proof);

        feedbackForReceipt[proof.receiptId] = true;
        Feedback[] storage list = _feedback[agentId];
        index = list.length;
        list.push(
            Feedback({
                client: msg.sender,
                score: score,
                revoked: false,
                createdAt: uint64(block.timestamp),
                tag: tag,
                taskId: proof.taskId,
                receiptId: proof.receiptId,
                contentHash: contentHash,
                uri: uri
            })
        );
        feedbackScoreSum[agentId] += score;
        feedbackActiveCount[agentId] += 1;
        emit FeedbackGiven(agentId, msg.sender, proof.receiptId, index, score, tag, proof.taskId, uri, contentHash);
    }

    function _checkPayment(address rated, PaymentProof calldata proof) internal view {
        (address owner, address agent, address gateway,,,,,) = escrow.tasks(proof.taskId);
        if (owner == address(0)) revert UnknownTask();
        if (owner != msg.sender) revert NotTaskOwner();
        if (!escrow.receiptSettled(proof.receiptId)) revert ReceiptNotSettled();
        if (rated != agent && rated != gateway && rated != proof.provider) revert AgentNotPartOfTask();
        bytes memory message =
            escrow.receiptMessage(proof.taskId, proof.receiptId, proof.provider, proof.amount, proof.resultHash);
        PqcAuth.requireSignature(gateway, message, proof.gatewaySignature);
    }

    /// @notice Withdraw your own rating.
    function revokeFeedback(uint256 agentId, uint256 index) external {
        Feedback[] storage list = _feedback[agentId];
        if (index >= list.length) revert UnknownFeedback();
        Feedback storage f = list[index];
        if (f.client != msg.sender) revert NotAuthorized();
        if (f.revoked) revert UnknownFeedback();
        f.revoked = true;
        feedbackScoreSum[agentId] -= f.score;
        feedbackActiveCount[agentId] -= 1;
        emit FeedbackRevoked(agentId, msg.sender, index);
    }

    function feedbackCount(uint256 agentId) external view returns (uint256) {
        return _feedback[agentId].length;
    }

    function getFeedback(uint256 agentId, uint256 index) external view returns (Feedback memory) {
        if (index >= _feedback[agentId].length) revert UnknownFeedback();
        return _feedback[agentId][index];
    }

    /// @notice Number of live ratings and their average (0-100, rounded down).
    function getSummary(uint256 agentId) external view returns (uint256 count, uint256 averageScore) {
        count = feedbackActiveCount[agentId];
        averageScore = count == 0 ? 0 : feedbackScoreSum[agentId] / count;
    }

    // -------------------------------------------------------------- validation

    /// @notice Ask `validator` to check one capability version. `requestHash` commits to the
    /// request data at `requestUri` and identifies the request.
    function requestValidation(
        uint256 agentId,
        address validator,
        bytes32 manifestHash,
        string calldata requestUri,
        bytes32 requestHash
    ) external {
        _controlled(agentId);
        if (validator == address(0)) revert ZeroAddress();
        if (manifestHash == bytes32(0) || requestHash == bytes32(0)) revert ZeroHash();
        if (bytes(requestUri).length > MAX_STRING) revert FieldTooLong();
        Validation storage v = _validations[requestHash];
        if (v.requestedAt != 0) revert ValidationExists();
        v.agentId = agentId;
        v.validator = validator;
        v.requester = msg.sender;
        v.manifestHash = manifestHash;
        v.requestedAt = uint64(block.timestamp);
        v.requestUri = requestUri;
        _validationsOf[manifestHash].push(requestHash);
        emit ValidationRequested(requestHash, agentId, validator, manifestHash, requestUri);
    }

    /// @notice The named validator answers (0-100). It may answer again to update its result.
    function respondValidation(
        bytes32 requestHash,
        uint8 response,
        string calldata responseUri,
        bytes32 responseHash,
        bytes32 tag
    ) external {
        Validation storage v = _validations[requestHash];
        if (v.requestedAt == 0) revert UnknownValidation();
        if (msg.sender != v.validator) revert NotValidator();
        if (response > 100) revert ScoreOutOfRange();
        if (bytes(responseUri).length > MAX_STRING) revert FieldTooLong();
        v.response = response;
        v.responded = true;
        v.respondedAt = uint64(block.timestamp);
        v.responseHash = responseHash;
        v.tag = tag;
        v.responseUri = responseUri;
        emit ValidationResponded(
            requestHash, v.agentId, msg.sender, v.manifestHash, response, responseUri, responseHash, tag
        );
    }

    function getValidation(bytes32 requestHash) external view returns (Validation memory) {
        if (_validations[requestHash].requestedAt == 0) revert UnknownValidation();
        return _validations[requestHash];
    }

    /// @notice Every validation request made for one capability version.
    function validationsOf(bytes32 manifestHash) external view returns (bytes32[] memory) {
        return _validationsOf[manifestHash];
    }
}
