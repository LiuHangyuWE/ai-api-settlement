// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultExit} from "../VaultExit.sol";
import {Snapshot, SignedVoucher, Phase} from "../../shared/Types.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

// 仅供 B 独立测试。预置已知账目，记录内部调用，不验消费票、不转 ERC-20。
// 联调时必须部署 ApiVault，不能部署本合约。
contract ExitHarness is VaultExit, EIP712 {
    mapping(address => Snapshot) private rows;
    address private immutable a;
    address private immutable b;
    uint256 public calls;
    uint256 public failAt;
    mapping(address => uint256) public refunded;
    constructor(address providerA, address providerB) EIP712("ApiVault", "1") {
        a = providerA;
        b = providerB;
    }
    function seed(address user, Snapshot calldata state, uint256 failOnCall) external {
        rows[user] = state;
        calls = 0;
        failAt = failOnCall;
        refunded[user] = 0;
    }
    function read(address user) external view returns (Snapshot memory) { return rows[user]; }
    function _providers() internal view override returns (address, address) { return (a, b); }
    function _snapshot(address user) internal view override returns (Snapshot memory) { return rows[user]; }
    function _typedHash(bytes32 hash) internal view override returns (bytes32) { return _hashTypedDataV4(hash); }
    function _markFrozen(address user, uint256 deadline) internal override {
        rows[user].phase = Phase.Frozen;
        rows[user].deadline = deadline;
    }
    function _payDelta(SignedVoucher calldata ticket) internal override returns (uint256 delta) {
        calls++;
        require(calls != failAt, "injected payout failure");
        Snapshot storage s = rows[ticket.voucher.user];
        bool first = ticket.voucher.provider == a;
        require(first || ticket.voucher.provider == b, "unexpected provider");
        delta = ticket.voucher.cumulativeAmount - (first ? s.settledA : s.settledB);
        require(delta > 0, "zero delta");
        s.balance -= delta;
        if (first) s.settledA += delta;
        else s.settledB += delta;
    }
    function _closeAndRefund(address user) internal override {
        Snapshot storage s = rows[user];
        refunded[user] += s.balance;
        s.balance = 0;
        s.phase = Phase.Closed;
    }
}
