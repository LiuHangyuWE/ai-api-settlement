// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IVaultExit, Close, SignedVoucher} from "../shared/Types.sol";
import {VaultPort} from "../shared/VaultPort.sol";

// B 的实现起点。只通过 VaultPort 读写 A 管理的状态。
abstract contract VaultExit is VaultPort, IVaultExit {
    error ExitPending();
    function cooperativeExit(Close calldata list, bytes calldata sigA, bytes calldata sigB,
                             SignedVoucher[] calldata unpaid) external override { revert ExitPending(); }
    function freeze() external override { revert ExitPending(); }
    function withdraw() external override { revert ExitPending(); }
}
