// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultCore} from "./core/VaultCore.sol";
import {VaultExit} from "./exit/VaultExit.sol";

// 唯一生产组合入口。两个模块在同一合约地址下共享账本与签名域。
contract ApiVault is VaultCore, VaultExit {
    constructor(address token, address providerA, address providerB)
        VaultCore(token, providerA, providerB) {}
}
