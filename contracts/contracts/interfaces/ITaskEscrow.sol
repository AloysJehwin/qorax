// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// The parts of the deployed TaskEscrow the registries read. TaskEscrow is the source of
/// truth for who owns a task, which agent works it, which gateway signs its receipts and
/// which receipts were actually paid.
interface ITaskEscrow {
    function tasks(bytes32 taskId)
        external
        view
        returns (
            address owner,
            address agent,
            address gateway,
            uint64 expiresAt,
            bool closed,
            uint256 budget,
            uint256 perCallCap,
            uint256 spent
        );

    function receiptSettled(bytes32 receiptId) external view returns (bool);

    function receiptMessage(bytes32 taskId, bytes32 receiptId, address provider, uint256 amount, bytes32 resultHash)
        external
        view
        returns (bytes memory);
}
