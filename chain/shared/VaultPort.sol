// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Snapshot, SignedVoucher} from "./Types.sol";

// 仅供同一合约内的模块调用。A 实现这六项，B 使用它们。不要加第二份账本。
abstract contract VaultPort {
    function _snapshot(address user) internal view virtual returns (Snapshot memory);
    function _providers() internal view virtual returns (address providerA, address providerB);
    function _typedHash(bytes32 structHash) internal view virtual returns (bytes32);
    // 核验消费票和余额并支付正差额。调用者权限由各外部入口检查。
    function _payDelta(SignedVoucher calldata ticket) internal virtual returns (uint256);
    function _markFrozen(address user, uint256 deadline) internal virtual;
    // 读取兑付后的余额，清退并把余款给 user。余额为零也要完成清退。
    function _closeAndRefund(address user) internal virtual;
}
