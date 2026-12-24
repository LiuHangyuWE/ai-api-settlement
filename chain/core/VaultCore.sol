// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IVaultCore, Snapshot, SignedVoucher} from "../shared/Types.sol";
import {VaultPort} from "../shared/VaultPort.sol";

// A 的实现起点。占位函数一律失败，避免把空实现误认为成功交易。
contract VaultCore is VaultPort, IVaultCore {
    error CorePending();
    constructor(address token, address providerA, address providerB) {}

    function open(uint256 amount, address session) external override { revert CorePending(); }
    function getAccountSnapshot(address user) external view override returns (Snapshot memory) {
        return _snapshot(user);
    }
    function settle(SignedVoucher calldata ticket) external override { revert CorePending(); }

    function _snapshot(address user) internal view override returns (Snapshot memory) { revert CorePending(); }
    function _providers() internal view override returns (address, address) { revert CorePending(); }
    function _typedHash(bytes32 structHash) internal view override returns (bytes32) { revert CorePending(); }
    function _payDelta(SignedVoucher calldata ticket) internal override returns (uint256) { revert CorePending(); }
    function _markFrozen(address user, uint256 deadline) internal override { revert CorePending(); }
    function _closeAndRefund(address user) internal override { revert CorePending(); }
}
