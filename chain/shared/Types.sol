// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

enum Phase { Empty, Active, Frozen, Closed }

struct Snapshot {
    uint256 blockNumber;
    uint256 epoch;
    address session;
    Phase phase;
    uint256 deadline;
    uint256 balance;
    uint256 settledA;
    uint256 settledB;
}

struct Voucher {
    address user;
    address provider;
    uint256 epoch;
    uint256 nonce;
    uint256 cumulativeAmount;
}

struct SignedVoucher { Voucher voucher; bytes signature; }

struct Close {
    address user;
    uint256 epoch;
    address providerA;
    uint256 totalA;
    address providerB;
    uint256 totalB;
}

interface IVaultCore {
    function open(uint256 amount, address session) external;
    function getAccountSnapshot(address user) external view returns (Snapshot memory);
    function settle(SignedVoucher calldata ticket) external;
}

interface IVaultExit {
    function cooperativeExit(Close calldata list, bytes calldata sigA, bytes calldata sigB,
                             SignedVoucher[] calldata unpaid) external;
    function freeze() external;
    function withdraw() external;
}
