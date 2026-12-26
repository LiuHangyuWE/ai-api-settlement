// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultCore} from "../VaultCore.sol";
import {SignedVoucher} from "../../shared/Types.sol";

/// @title CoreHarness
/// @notice 仅用于 A 模块单元测试，暴露 VaultPort 内部方法以独立验证冻结边界、清退退款与内部兑付。
/// 真实组合部署必须使用 ApiVault.sol，严禁部署本合约。
contract CoreHarness is VaultCore {
    constructor(address token, address providerA, address providerB)
        VaultCore(token, providerA, providerB)
    {}

    function exposeProviders() external view returns (address, address) {
        return _providers();
    }

    function exposeTypedHash(bytes32 structHash) external view returns (bytes32) {
        return _typedHash(structHash);
    }

    function exposePayDelta(SignedVoucher calldata ticket) external returns (uint256) {
        return _payDelta(ticket);
    }

    function exposeMarkFrozen(address user, uint256 deadline) external {
        _markFrozen(user, deadline);
    }

    function exposeCloseAndRefund(address user) external {
        _closeAndRefund(user);
    }

    /// @notice 模拟 B 的协同清退：单笔交易内先后支付两笔差额并清退，任一环节失败须整笔回滚。
    function exposePayTwoAndClose(
        SignedVoucher calldata first,
        SignedVoucher calldata second,
        address user
    ) external returns (uint256 delta1, uint256 delta2) {
        delta1 = _payDelta(first);
        delta2 = _payDelta(second);
        _closeAndRefund(user);
    }
}
