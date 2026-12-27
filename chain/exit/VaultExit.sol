// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IVaultExit, Close, SignedVoucher, Snapshot, Phase} from "../shared/Types.sol";
import {VaultPort} from "../shared/VaultPort.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

// B 的实现：退出入口、清单检查、退出时的授权与时间边界。
// 余额、水位、实际代币支付和退款全部通过 VaultPort 交给 A。
abstract contract VaultExit is VaultPort, IVaultExit {
    uint256 private constant CHALLENGE_WINDOW = 86400;

    bytes32 private constant CLOSE_TYPEHASH = keccak256(
        "Close(address user,uint256 epoch,address providerA,uint256 totalA,address providerB,uint256 totalB)"
    );

    error ExitNotActive();
    error ExitNotFrozen();
    error ExitNotDue();
    error ExitCallerMismatch();
    error ExitEpochMismatch();
    error ExitProviderMismatch();
    error ExitTotalBelowSettled();
    error ExitInvalidSignature();
    error ExitTicketCountMismatch();
    error ExitTicketMismatch();

    function cooperativeExit(Close calldata list, bytes calldata sigA, bytes calldata sigB,
                             SignedVoucher[] calldata unpaid) external override {
        Snapshot memory s = _snapshot(msg.sender);
        _verifyExit(list, sigA, sigB, s, unpaid.length);

        (address providerA, address providerB) = _providers();
        uint256 index;
        if (list.totalA > s.settledA) {
            _payChecked(unpaid[index], list, providerA, list.totalA);
            index++;
        }
        if (list.totalB > s.settledB) {
            _payChecked(unpaid[index], list, providerB, list.totalB);
            index++;
        }
        if (index != unpaid.length) revert ExitTicketCountMismatch();

        // 任一上游失败都会回滚整笔交易，包括上面的已付款项。
        _closeAndRefund(msg.sender);
    }

    function freeze() external override {
        Snapshot memory s = _snapshot(msg.sender);
        if (s.phase != Phase.Active) revert ExitNotActive();
        // 只从活跃转为冻结一次；重复冻结因阶段不再是活跃而失败，不会延长期限。
        _markFrozen(msg.sender, block.timestamp + CHALLENGE_WINDOW);
    }

    function withdraw() external override {
        Snapshot memory s = _snapshot(msg.sender);
        if (s.phase != Phase.Frozen) revert ExitNotFrozen();
        if (block.timestamp < s.deadline) revert ExitNotDue();
        _closeAndRefund(msg.sender);
    }

    function _verifyExit(Close calldata list, bytes calldata sigA, bytes calldata sigB, Snapshot memory s,
                         uint256 ticketCount) private view {
        if (s.phase != Phase.Active) revert ExitNotActive();
        if (list.user != msg.sender) revert ExitCallerMismatch();
        if (list.epoch != s.epoch) revert ExitEpochMismatch();

        (address providerA, address providerB) = _providers();
        if (list.providerA != providerA || list.providerB != providerB) revert ExitProviderMismatch();

        // 最终累计额不得低于本轮已结水位，否则视为回退清单。
        if (list.totalA < s.settledA || list.totalB < s.settledB) revert ExitTotalBelowSettled();

        bytes32 digest = _typedHash(_closeHash(list));
        if (ECDSA.recover(digest, sigA) != providerA) revert ExitInvalidSignature();
        if (ECDSA.recover(digest, sigB) != providerB) revert ExitInvalidSignature();

        uint256 expected = (list.totalA > s.settledA ? 1 : 0) + (list.totalB > s.settledB ? 1 : 0);
        if (ticketCount != expected) revert ExitTicketCountMismatch();
    }

    function _closeHash(Close calldata list) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CLOSE_TYPEHASH,
                list.user,
                list.epoch,
                list.providerA,
                list.totalA,
                list.providerB,
                list.totalB
            )
        );
    }

    function _payChecked(SignedVoucher calldata ticket, Close calldata list, address provider, uint256 total)
        private
    {
        if (ticket.voucher.user != list.user
            || ticket.voucher.epoch != list.epoch
            || ticket.voucher.provider != provider
            || ticket.voucher.cumulativeAmount != total) {
            revert ExitTicketMismatch();
        }
        _payDelta(ticket);
    }
}
