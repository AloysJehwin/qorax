// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IQorePQC} from "./interfaces/IQorePQC.sol";

/// @title AgentRollup
/// @notice Settlement contract of the QoreAgent L2: an app-specific optimistic rollup for
/// agent micro-payments, settled on QoreChain's EVM lane.
///
/// - L1 deposits credit an L2 account (an EVM address).
/// - A bonded sequencer posts batches. The batch data travels as calldata (data
///   availability on L1); the contract stores only its hash, the resulting state root and
///   the root of the batch's withdrawals. Every batch carries the sequencer's ML-DSA-87
///   signature, checked here with pqcVerify against the key the sequencer registered.
/// - Payments are payer-signed cumulative vouchers per (payer, payee). A batch carries one
///   ML-DSA-87 signature per pair however many payments the pair made since the last batch.
/// - Every operation in a batch carries the state root after it. Anyone can challenge one
///   operation inside the challenge window: the contract re-executes that single step on
///   sparse-Merkle witnesses, including pqcVerify of the payer's authorization. If the step
///   is invalid or its root is wrong, the batch and every later one are rejected and the
///   sequencer's bond is slashed: half to the challenger, half kept by this contract.
/// - Once a batch is final, its withdrawals are paid against a Merkle proof, once each.
///
/// State: a depth-256 sparse Merkle tree (keccak256, empty subtrees hash to zero) with two
/// kinds of leaves: accounts (balance, withdrawal nonce) and payment channels (cumulative
/// amount settled from payer to payee).
contract AgentRollup {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    uint8 public constant OP_DEPOSIT = 1;
    uint8 public constant OP_VOUCHER = 2;
    uint8 public constant OP_WITHDRAW = 3;

    uint8 public constant PENDING = 1;
    uint8 public constant REJECTED = 2;

    /// Why a challenge was upheld.
    uint8 public constant FRAUD_INVALID_OP = 1;
    uint8 public constant FRAUD_WRONG_ROOT = 2;

    /// Seconds a batch stays open to challenges.
    uint256 public immutable challengeWindow;
    /// Smallest bond a sequencer must hold to post batches (wei).
    uint256 public immutable minBond;
    /// QoreChain's Cosmos chain id (e.g. "qorechain-diana"). Payers and withdrawing accounts
    /// may sign either the raw message or, as QoreX's signArbitrary does (QoreSign), the bytes
    /// "qorechain-msg-v1|" + chainId + "|" followed by the message. Empty: raw only.
    string public qoreSignChainId;

    struct Sequencer {
        address owner;
        uint128 bond;
        uint64 lastFinalAt;
        bool slashed;
    }

    struct Deposit {
        address account;
        uint128 amount;
        uint64 at;
    }

    struct Batch {
        bytes32 prevStateRoot;
        bytes32 stateRoot;
        bytes32 dataHash;
        bytes32 withdrawalsRoot;
        bytes32 sequencer;
        uint64 postedAt;
        uint64 finalAt;
        uint64 postedBlock;
        uint64 depositsFrom;
        uint64 depositsTo;
        uint32 opCount;
        uint32 withdrawalCount;
        uint8 status;
    }

    /// One sparse-Merkle leaf as it was before the step: its two values and its siblings
    /// (bit d of `bitmap` set = the sibling at depth d is the next non-zero entry).
    struct Witness {
        uint256 a;
        uint256 b;
        uint256 bitmap;
        bytes32[] siblings;
    }

    mapping(bytes32 sequencerId => Sequencer) public sequencers;
    Deposit[] public deposits;
    Batch[] internal _batches;
    /// 1 + index of the latest batch that is not rejected (0: none).
    uint256 public tip;
    /// First deposit no live batch has consumed yet.
    uint256 public nextDeposit;
    mapping(uint256 batchIndex => mapping(uint256 withdrawalIndex => bool)) public claimed;
    uint256 public totalDeposited;
    uint256 public totalClaimed;
    /// The half of slashed bonds no one receives.
    uint256 public slashedKept;

    event Deposited(uint256 indexed index, address indexed from, address indexed account, uint256 amount);
    event SequencerRegistered(bytes32 indexed sequencerId, address indexed owner, uint256 bond);
    event SequencerUnbonded(bytes32 indexed sequencerId, address indexed owner, uint256 amount);
    event BatchSubmitted(
        uint256 indexed index,
        bytes32 indexed sequencerId,
        bytes32 prevStateRoot,
        bytes32 stateRoot,
        bytes32 dataHash,
        bytes32 withdrawalsRoot,
        uint32 opCount,
        uint64 depositsTo,
        uint64 finalAt
    );
    event BatchRejected(uint256 indexed index, uint256 indexed challengedIndex);
    event ChallengeUpheld(
        uint256 indexed index, uint256 opIndex, address indexed challenger, uint8 reason, uint256 reward, uint256 kept
    );
    event Claimed(uint256 indexed batchIndex, uint256 indexed withdrawalIndex, address indexed recipient, uint256 amount);

    error ZeroAmount();
    error BondTooSmall();
    error NotSequencerOwner();
    error SequencerSlashed();
    error BadProofOfPossession();
    error NotBonded();
    error StillChallengeable();
    error BadSequencerSignature();
    error EmptyBatch();
    error MalformedBatch(uint256 offset);
    error DepositOutOfOrder(uint256 expected, uint256 got);
    error UnknownBatch();
    error NotChallengeable();
    error WindowClosed();
    error WrongData();
    error BadOpIndex();
    error BadWitness(uint256 leaf);
    error MissingWitness();
    error NoFraud();
    error NotFinal();
    error AlreadyClaimed();
    error BadWithdrawalProof();
    error TransferFailed();
    error AmountTooLarge();

    constructor(uint256 challengeWindow_, uint256 minBond_, string memory qoreSignChainId_) {
        challengeWindow = challengeWindow_;
        minBond = minBond_;
        qoreSignChainId = qoreSignChainId_;
    }

    // ------------------------------------------------------------------ deposits

    /// @notice Credit `account` on L2 with the value sent. The sequencer must include
    /// deposits in order; the batch that does is checked against this list.
    function deposit(address account) external payable {
        if (msg.value == 0) revert ZeroAmount();
        if (msg.value > type(uint128).max) revert AmountTooLarge();
        deposits.push(Deposit({account: account, amount: uint128(msg.value), at: uint64(block.timestamp)}));
        totalDeposited += msg.value;
        emit Deposited(deposits.length - 1, msg.sender, account, msg.value);
    }

    function depositCount() external view returns (uint256) {
        return deposits.length;
    }

    // ------------------------------------------------------------------ sequencers

    /// @notice The bytes a sequencer key signs to prove it belongs to the bond's owner.
    function sequencerMessage(address owner, bytes32 sequencerId) public view returns (bytes memory) {
        return abi.encodePacked("Qorax:l2sequencer:v1", block.chainid, address(this), owner, sequencerId);
    }

    /// @notice Bond an ML-DSA-87 sequencer key. The id is keccak256(pubkey); the signature
    /// proves possession of the key, so no one can bond (and squat) someone else's key.
    function registerSequencer(bytes calldata pubkey, bytes calldata possession) external payable {
        bytes32 id = keccak256(pubkey);
        Sequencer storage s = sequencers[id];
        if (s.slashed) revert SequencerSlashed();
        if (s.owner != address(0) && s.owner != msg.sender) revert NotSequencerOwner();
        if (!PQC_VERIFY.pqcVerify(pubkey, possession, sequencerMessage(msg.sender, id))) revert BadProofOfPossession();
        uint256 bond = uint256(s.bond) + msg.value;
        if (bond < minBond) revert BondTooSmall();
        if (bond > type(uint128).max) revert AmountTooLarge();
        s.owner = msg.sender;
        s.bond = uint128(bond);
        emit SequencerRegistered(id, msg.sender, bond);
    }

    /// @notice Take the bond back once every batch the sequencer posted is past its window.
    function unbond(bytes32 sequencerId) external {
        Sequencer storage s = sequencers[sequencerId];
        if (s.owner != msg.sender) revert NotSequencerOwner();
        if (s.slashed) revert SequencerSlashed();
        if (block.timestamp < s.lastFinalAt) revert StillChallengeable();
        uint256 amount = s.bond;
        s.bond = 0;
        emit SequencerUnbonded(sequencerId, msg.sender, amount);
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ------------------------------------------------------------------ batches

    /// @notice What the sequencer signs for batch `index`: bound to this chain, this
    /// contract, the parent root and the exact batch data.
    function batchMessage(uint256 index, bytes32 prevStateRoot, bytes32 dataHash) public view returns (bytes memory) {
        return abi.encodePacked("Qorax:l2batch:v1", block.chainid, address(this), index, prevStateRoot, dataHash);
    }

    /// @notice Post a batch. `data` is the packed list of operations, each followed by the
    /// state root after it; it stays in this transaction's calldata for anyone to re-execute.
    /// Anyone may relay; the sequencer's ML-DSA-87 signature is what authorizes the batch.
    function submitBatch(bytes calldata data, bytes calldata sequencerPubkey, bytes calldata signature)
        external
        returns (uint256 index)
    {
        bytes32 id = keccak256(sequencerPubkey);
        Sequencer storage s = sequencers[id];
        if (s.slashed) revert SequencerSlashed();
        if (s.bond < minBond) revert NotBonded();

        index = _batches.length;
        bytes32 prevRoot = tip == 0 ? bytes32(0) : _batches[tip - 1].stateRoot;
        bytes32 dataHash = keccak256(data);
        if (!PQC_VERIFY.pqcVerify(sequencerPubkey, signature, batchMessage(index, prevRoot, dataHash))) {
            revert BadSequencerSignature();
        }
        Scan memory sc = _scan(data, prevRoot, nextDeposit);
        // A sequencer cannot sit on deposits: once one is older than the challenge window,
        // no batch is accepted until it is included.
        if (sc.depositsTo < deposits.length && deposits[sc.depositsTo].at + challengeWindow < block.timestamp) {
            revert DepositOutOfOrder(sc.depositsTo, deposits.length);
        }
        s.lastFinalAt = _record(index, id, prevRoot, dataHash, sc);
    }

    struct Scan {
        bytes32 stateRoot;
        bytes32 withdrawalsRoot;
        uint256 depositsTo;
        uint256 ops;
        uint256 withdrawals;
    }

    function _record(uint256 index, bytes32 id, bytes32 prevRoot, bytes32 dataHash, Scan memory sc)
        internal
        returns (uint64 finalAt)
    {
        finalAt = uint64(block.timestamp + challengeWindow);
        if (tip != 0 && _batches[tip - 1].finalAt > finalAt) finalAt = _batches[tip - 1].finalAt;
        _batches.push(
            Batch({
                prevStateRoot: prevRoot,
                stateRoot: sc.stateRoot,
                dataHash: dataHash,
                withdrawalsRoot: sc.withdrawalsRoot,
                sequencer: id,
                postedAt: uint64(block.timestamp),
                finalAt: finalAt,
                postedBlock: uint64(block.number),
                depositsFrom: uint64(nextDeposit),
                depositsTo: uint64(sc.depositsTo),
                opCount: uint32(sc.ops),
                withdrawalCount: uint32(sc.withdrawals),
                status: PENDING
            })
        );
        tip = index + 1;
        nextDeposit = sc.depositsTo;
        emit BatchSubmitted(
            index,
            id,
            prevRoot,
            sc.stateRoot,
            dataHash,
            sc.withdrawalsRoot,
            uint32(sc.ops),
            uint64(sc.depositsTo),
            finalAt
        );
    }

    function batchCount() external view returns (uint256) {
        return _batches.length;
    }

    function getBatch(uint256 index) external view returns (Batch memory) {
        if (index >= _batches.length) revert UnknownBatch();
        return _batches[index];
    }

    /// @notice Final: past its window and not rejected (then every earlier live batch is final too).
    function isFinal(uint256 index) public view returns (bool) {
        if (index >= _batches.length) return false;
        Batch storage b = _batches[index];
        return b.status == PENDING && block.timestamp >= b.finalAt;
    }

    // ------------------------------------------------------------------ challenges

    /// @notice Prove that operation `opIndex` of batch `index` is invalid or produces the
    /// wrong state root. `data` is the batch data again (checked against its hash);
    /// `witnesses` are the leaves the operation touches, in order, as they were before it.
    /// A challenge that proves nothing reverts.
    function challenge(uint256 index, bytes calldata data, uint256 opIndex, Witness[] calldata witnesses) external {
        if (index >= _batches.length) revert UnknownBatch();
        Batch storage b = _batches[index];
        if (b.status != PENDING) revert NotChallengeable();
        if (block.timestamp >= b.finalAt) revert WindowClosed();
        if (keccak256(data) != b.dataHash) revert WrongData();

        (uint256 off, bytes32 pre) = _seek(data, opIndex, b.prevStateRoot);
        (bool valid, bytes32 post, bytes32 claimedPost) = _execute(data, off, pre, witnesses);
        if (valid && post == claimedPost) revert NoFraud();

        _reject(index, opIndex, valid ? FRAUD_WRONG_ROOT : FRAUD_INVALID_OP);
    }

    function _reject(uint256 index, uint256 opIndex, uint8 reason) internal {
        Batch storage b = _batches[index];
        for (uint256 j = index; j < _batches.length; j++) {
            if (_batches[j].status == PENDING) {
                _batches[j].status = REJECTED;
                emit BatchRejected(j, index);
            }
        }
        uint256 t = index;
        while (t > 0 && _batches[t - 1].status == REJECTED) t--;
        tip = t;
        nextDeposit = b.depositsFrom;

        Sequencer storage s = sequencers[b.sequencer];
        uint256 bond = s.bond;
        s.bond = 0;
        s.slashed = true;
        uint256 reward = bond / 2;
        slashedKept += bond - reward;
        emit ChallengeUpheld(index, opIndex, msg.sender, reason, reward, bond - reward);
        if (reward > 0) {
            (bool ok,) = payable(msg.sender).call{value: reward}("");
            if (!ok) revert TransferFailed();
        }
    }

    // ------------------------------------------------------------------ withdrawals

    function withdrawalLeaf(uint256 withdrawalIndex, address account, address recipient, uint256 amount, uint256 nonce)
        public
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encodePacked(
                "Qorax:l2exit:v1", uint32(withdrawalIndex), account, recipient, uint128(amount), uint64(nonce)
            )
        );
    }

    /// @notice Pay a withdrawal of a final batch to its recipient. Anyone may relay it.
    function claim(
        uint256 batchIndex,
        uint256 withdrawalIndex,
        address account,
        address payable recipient,
        uint256 amount,
        uint256 nonce,
        bytes32[] calldata proof
    ) external {
        if (!isFinal(batchIndex)) revert NotFinal();
        Batch storage b = _batches[batchIndex];
        if (withdrawalIndex >= b.withdrawalCount) revert BadWithdrawalProof();
        if (claimed[batchIndex][withdrawalIndex]) revert AlreadyClaimed();
        bytes32 node = withdrawalLeaf(withdrawalIndex, account, recipient, amount, nonce);
        uint256 pos = withdrawalIndex;
        for (uint256 i = 0; i < proof.length; i++) {
            node = (pos & 1) == 0 ? keccak256(abi.encodePacked(node, proof[i])) : keccak256(abi.encodePacked(proof[i], node));
            pos >>= 1;
        }
        if (node != b.withdrawalsRoot) revert BadWithdrawalProof();
        claimed[batchIndex][withdrawalIndex] = true;
        totalClaimed += amount;
        emit Claimed(batchIndex, withdrawalIndex, recipient, amount);
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ------------------------------------------------------------------ signed messages

    /// @notice What a payer signs: "the total I have paid `payee` on this rollup is `cumulative`".
    function voucherMessage(address payer, address payee, uint256 cumulative) public view returns (bytes memory) {
        return abi.encodePacked("Qorax:l2voucher:v1", block.chainid, address(this), payer, payee, uint128(cumulative));
    }

    /// @notice What an account signs to move `amount` of its L2 balance to `recipient` on L1.
    function withdrawMessage(address account, address recipient, uint256 amount, uint256 nonce)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            "Qorax:l2withdraw:v1", block.chainid, address(this), account, recipient, uint128(amount), uint64(nonce)
        );
    }

    // ------------------------------------------------------------------ sparse Merkle tree

    function accountKey(address account) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(uint8(1), account));
    }

    function channelKey(address payer, address payee) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(uint8(2), payer, payee));
    }

    function leafHash(bytes32 key, uint256 a, uint256 b) public pure returns (bytes32) {
        if (a == 0 && b == 0) return bytes32(0);
        return keccak256(abi.encodePacked(key, a, b));
    }

    function computeRoot(bytes32 key, bytes32 leaf, uint256 bitmap, bytes32[] calldata siblings)
        public
        pure
        returns (bytes32 node)
    {
        node = leaf;
        uint256 k = uint256(key);
        uint256 j = 0;
        for (uint256 d = 0; d < 256; d++) {
            bytes32 sib;
            if ((bitmap >> d) & 1 == 1) {
                if (j >= siblings.length) revert MissingWitness();
                sib = siblings[j++];
            }
            if ((k >> d) & 1 == 1) {
                if (sib != bytes32(0) || node != bytes32(0)) node = keccak256(abi.encodePacked(sib, node));
            } else {
                if (node != bytes32(0) || sib != bytes32(0)) node = keccak256(abi.encodePacked(node, sib));
            }
        }
        if (j != siblings.length) revert MissingWitness();
    }

    // ------------------------------------------------------------------ batch data

    // Operation layouts (packed, big-endian), each followed by the 32-byte state root after it:
    //   DEPOSIT  0x01 | index u64                                                   (9 + 32)
    //   VOUCHER  0x02 | payer | payee | cumulative u128 | sigLen u16 | sig          (59 + sig + 32)
    //   WITHDRAW 0x03 | account | recipient | amount u128 | nonce u64 | sigLen u16 | sig  (67 + sig + 32)

    function _u16(bytes calldata d, uint256 o) private pure returns (uint256) {
        return uint256(uint16(bytes2(d[o:o + 2])));
    }

    function _u64(bytes calldata d, uint256 o) private pure returns (uint256) {
        return uint256(uint64(bytes8(d[o:o + 8])));
    }

    function _u128(bytes calldata d, uint256 o) private pure returns (uint256) {
        return uint256(uint128(bytes16(d[o:o + 16])));
    }

    function _addr(bytes calldata d, uint256 o) private pure returns (address) {
        return address(bytes20(d[o:o + 20]));
    }

    /// Length of the operation at `o` (root included); reverts on anything malformed.
    function _opLength(bytes calldata d, uint256 o) private pure returns (uint256 len) {
        uint8 kind = uint8(d[o]);
        if (kind == OP_DEPOSIT) {
            len = 41;
        } else if (kind == OP_VOUCHER) {
            if (o + 59 > d.length) revert MalformedBatch(o);
            len = 91 + _u16(d, o + 57);
        } else if (kind == OP_WITHDRAW) {
            if (o + 67 > d.length) revert MalformedBatch(o);
            len = 99 + _u16(d, o + 65);
        } else {
            revert MalformedBatch(o);
        }
        if (o + len > d.length) revert MalformedBatch(o);
    }

    /// Validate the structure, check deposits are consumed in order, and derive the final
    /// state root and the withdrawals root. Signatures and balances are NOT checked here:
    /// that is what challenges are for.
    function _scan(bytes calldata d, bytes32 prevRoot, uint256 depositsFrom) internal view returns (Scan memory sc) {
        if (d.length == 0) revert EmptyBatch();
        sc.stateRoot = prevRoot;
        sc.depositsTo = depositsFrom;
        bytes32[] memory leaves = new bytes32[](d.length / 99 + 1);
        uint256 o = 0;
        while (o < d.length) {
            uint256 len = _opLength(d, o);
            uint8 kind = uint8(d[o]);
            if (kind == OP_DEPOSIT) {
                uint256 idx = _u64(d, o + 1);
                if (idx != sc.depositsTo || idx >= deposits.length) revert DepositOutOfOrder(sc.depositsTo, idx);
                sc.depositsTo++;
            } else if (kind == OP_WITHDRAW) {
                leaves[sc.withdrawals] = withdrawalLeaf(
                    sc.withdrawals, _addr(d, o + 1), _addr(d, o + 21), _u128(d, o + 41), _u64(d, o + 57)
                );
                sc.withdrawals++;
            }
            sc.stateRoot = bytes32(d[o + len - 32:o + len]);
            o += len;
            sc.ops++;
        }
        sc.withdrawalsRoot = _merkleRoot(leaves, sc.withdrawals);
    }

    function _merkleRoot(bytes32[] memory nodes, uint256 n) internal pure returns (bytes32) {
        if (n == 0) return bytes32(0);
        while (n > 1) {
            uint256 m = (n + 1) / 2;
            for (uint256 i = 0; i < m; i++) {
                bytes32 left = nodes[2 * i];
                bytes32 right = 2 * i + 1 < n ? nodes[2 * i + 1] : bytes32(0);
                nodes[i] = keccak256(abi.encodePacked(left, right));
            }
            n = m;
        }
        return nodes[0];
    }

    /// Offset of operation `opIndex` and the state root before it.
    function _seek(bytes calldata d, uint256 opIndex, bytes32 prevRoot) internal pure returns (uint256 o, bytes32 pre) {
        pre = prevRoot;
        for (uint256 i = 0; i < opIndex; i++) {
            if (o >= d.length) revert BadOpIndex();
            uint256 len = _opLength(d, o);
            pre = bytes32(d[o + len - 32:o + len]);
            o += len;
        }
        if (o >= d.length) revert BadOpIndex();
    }

    /// Revert unless witness `i` is given and is the leaf `key` in `root`.
    function _check(bytes32 root, bytes32 key, Witness[] calldata ws, uint256 i) internal pure {
        if (i >= ws.length) revert MissingWitness();
        Witness calldata w = ws[i];
        if (computeRoot(key, leafHash(key, w.a, w.b), w.bitmap, w.siblings) != root) revert BadWitness(i);
    }

    /// The root once the (already checked) leaf `key` holds (a, b).
    function _set(bytes32 key, Witness calldata w, uint256 a, uint256 b) internal pure returns (bytes32) {
        return computeRoot(key, leafHash(key, a, b), w.bitmap, w.siblings);
    }

    /// Re-execute one operation. Returns whether it is valid and, if so, the root it yields.
    /// Every witness is checked against the current root before any of its values is used.
    function _execute(bytes calldata d, uint256 o, bytes32 pre, Witness[] calldata w)
        internal
        view
        returns (bool valid, bytes32 post, bytes32 claimedPost)
    {
        uint256 len = _opLength(d, o);
        claimedPost = bytes32(d[o + len - 32:o + len]);
        uint8 kind = uint8(d[o]);
        if (kind == OP_DEPOSIT) {
            (valid, post) = _execDeposit(d, o, pre, w);
        } else if (kind == OP_VOUCHER) {
            (valid, post) = _execVoucher(d, o, pre, w);
        } else {
            (valid, post) = _execWithdraw(d, o, pre, w);
        }
    }

    function _execDeposit(bytes calldata d, uint256 o, bytes32 pre, Witness[] calldata w)
        internal
        view
        returns (bool, bytes32)
    {
        Deposit storage dep = deposits[_u64(d, o + 1)];
        bytes32 key = accountKey(dep.account);
        _check(pre, key, w, 0);
        uint256 credited = w[0].a + dep.amount;
        if (credited > type(uint128).max) return (false, bytes32(0));
        return (true, _set(key, w[0], credited, w[0].b));
    }

    function _execVoucher(bytes calldata d, uint256 o, bytes32 pre, Witness[] calldata w)
        internal
        view
        returns (bool, bytes32)
    {
        if (_addr(d, o + 1) == _addr(d, o + 21) || !_voucherSigned(d, o)) return (false, bytes32(0));
        uint256 cumulative = _u128(d, o + 41);
        bytes32 key = channelKey(_addr(d, o + 1), _addr(d, o + 21));
        _check(pre, key, w, 0);
        if (cumulative <= w[0].a) return (false, bytes32(0));
        uint256 delta = cumulative - w[0].a;
        bytes32 r = _set(key, w[0], cumulative, 0);
        key = accountKey(_addr(d, o + 1));
        _check(r, key, w, 1);
        if (w[1].a < delta) return (false, bytes32(0));
        r = _set(key, w[1], w[1].a - delta, w[1].b);
        key = accountKey(_addr(d, o + 21));
        _check(r, key, w, 2);
        if (w[2].a + delta > type(uint128).max) return (false, bytes32(0));
        return (true, _set(key, w[2], w[2].a + delta, w[2].b));
    }

    function _execWithdraw(bytes calldata d, uint256 o, bytes32 pre, Witness[] calldata w)
        internal
        view
        returns (bool, bytes32)
    {
        uint256 amount = _u128(d, o + 41);
        if (amount == 0 || !_withdrawalSigned(d, o)) return (false, bytes32(0));
        bytes32 key = accountKey(_addr(d, o + 1));
        _check(pre, key, w, 0);
        if (_u64(d, o + 57) != w[0].b || amount > w[0].a) return (false, bytes32(0));
        return (true, _set(key, w[0], w[0].a - amount, w[0].b + 1));
    }

    function _voucherSigned(bytes calldata d, uint256 o) internal view returns (bool) {
        address payer = _addr(d, o + 1);
        bytes memory message = voucherMessage(payer, _addr(d, o + 21), _u128(d, o + 41));
        return _signedBy(payer, d[o + 59:o + 59 + _u16(d, o + 57)], message);
    }

    function _withdrawalSigned(bytes calldata d, uint256 o) internal view returns (bool) {
        address account = _addr(d, o + 1);
        bytes memory message = withdrawMessage(account, _addr(d, o + 21), _u128(d, o + 41), _u64(d, o + 57));
        return _signedBy(account, d[o + 67:o + 67 + _u16(d, o + 65)], message);
    }

    /// `account` authorized `message`: its ML-DSA-87 key is registered (with proof of
    /// possession) in QoreChain's key registry and the signature verifies against it.
    function _signedBy(address account, bytes calldata signature, bytes memory message) internal view returns (bool) {
        (bool registered,, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(account);
        if (!registered || !proven || pubkey.length == 0) return false;
        if (PQC_VERIFY.pqcVerify(pubkey, signature, message)) return true;
        // The same authorization signed in a browser through QoreX (QoreSign message form).
        return bytes(qoreSignChainId).length > 0 && PQC_VERIFY.pqcVerify(pubkey, signature, qoreSignMessage(message));
    }

    /// @notice What QoreX's signArbitrary signs with ML-DSA-87 for `message` (QoreSign's
    /// messagePqSignBytes): "qorechain-msg-v1|" + chainId + "|" followed by the message bytes.
    function qoreSignMessage(bytes memory message) public view returns (bytes memory) {
        return abi.encodePacked("qorechain-msg-v1|", qoreSignChainId, "|", message);
    }
}
