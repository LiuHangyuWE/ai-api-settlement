// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IVaultCore, Phase, Snapshot, Voucher, SignedVoucher} from "../shared/Types.sol";
import {VaultPort} from "../shared/VaultPort.sol";

/// @title VaultCore
/// @notice A 组员模块：金库资金账本、EIP-712 消费票验签、差额结算及 VaultPort 内部实现。
contract VaultCore is VaultPort, IVaultCore, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 private constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(address user,address provider,uint256 epoch,uint256 nonce,uint256 cumulativeAmount)"
    );

    struct AccountState {
        uint256 epoch;
        address session;
        Phase phase;
        uint256 deadline;
        uint256 balance;
    }

    IERC20 private immutable _token;
    address private immutable _providerA;
    address private immutable _providerB;

    mapping(address => AccountState) private _accounts;
    mapping(address => mapping(uint256 => mapping(address => uint256))) private _settled;

    error CoreInvalidToken();
    error CoreInvalidProvider();
    error CoreDuplicateProvider();
    error CoreInvalidAmount();
    error CoreInvalidSession();
    error CoreInvalidUser();
    error CoreInvalidPhase(Phase current);
    error CoreUnauthorizedCaller();
    error CoreDeadlinePassed();
    error CoreDeadlineNotReached();
    error CoreInvalidDeadline();
    error CoreInvalidEpoch(uint256 provided, uint256 expected);
    error CoreInvalidNonce();
    error CoreInvalidSignature();
    error CoreStaleVoucher(uint256 cumulativeAmount, uint256 settled);
    error CoreInsufficientBalance(uint256 balance, uint256 required);

    event AccountOpened(address indexed user, uint256 indexed epoch, address session, uint256 amount);
    event VoucherSettled(
        address indexed user,
        address indexed provider,
        uint256 indexed epoch,
        uint256 nonce,
        uint256 cumulativeAmount,
        uint256 delta
    );
    event AccountFrozen(address indexed user, uint256 indexed epoch, uint256 deadline);
    event AccountClosed(address indexed user, uint256 indexed epoch, uint256 refunded);

    constructor(address token, address providerA, address providerB) EIP712("ApiVault", "1") {
        if (token == address(0)) revert CoreInvalidToken();
        if (providerA == address(0) || providerB == address(0)) revert CoreInvalidProvider();
        if (providerA == providerB) revert CoreDuplicateProvider();
        _token = IERC20(token);
        _providerA = providerA;
        _providerB = providerB;
    }

    /// @notice 首次或清退后入金开通新一轮账期。本合约假定接入标准无转账手续费 ERC-20 代币。
    function open(uint256 amount, address session) external override nonReentrant {
        if (amount == 0) revert CoreInvalidAmount();
        if (session == address(0)) revert CoreInvalidSession();

        AccountState storage acc = _accounts[msg.sender];
        if (acc.phase != Phase.Empty && acc.phase != Phase.Closed) {
            revert CoreInvalidPhase(acc.phase);
        }

        uint256 nextEpoch = acc.epoch + 1;
        acc.epoch = nextEpoch;
        acc.session = session;
        acc.phase = Phase.Active;
        acc.deadline = 0;
        acc.balance = amount;

        _token.safeTransferFrom(msg.sender, address(this), amount);
        emit AccountOpened(msg.sender, nextEpoch, session, amount);
    }

    function getAccountSnapshot(address user) external view override returns (Snapshot memory) {
        return _snapshot(user);
    }

    function settle(SignedVoucher calldata ticket) external override nonReentrant {
        Voucher calldata v = ticket.voucher;
        if (msg.sender != v.provider) revert CoreUnauthorizedCaller();

        AccountState storage acc = _accounts[v.user];
        if (acc.phase == Phase.Frozen) {
            if (block.timestamp >= acc.deadline) revert CoreDeadlinePassed();
        } else if (acc.phase != Phase.Active) {
            revert CoreInvalidPhase(acc.phase);
        }

        _payDelta(ticket);
    }

    function _snapshot(address user) internal view override returns (Snapshot memory) {
        AccountState storage acc = _accounts[user];
        uint256 ep = acc.epoch;
        return Snapshot({
            blockNumber: block.number,
            epoch: ep,
            session: acc.session,
            phase: acc.phase,
            deadline: acc.deadline,
            balance: acc.balance,
            settledA: _settled[user][ep][_providerA],
            settledB: _settled[user][ep][_providerB]
        });
    }

    function _providers() internal view override returns (address, address) {
        return (_providerA, _providerB);
    }

    function _typedHash(bytes32 structHash) internal view override returns (bytes32) {
        return _hashTypedDataV4(structHash);
    }

    function _payDelta(SignedVoucher calldata ticket) internal override returns (uint256 delta) {
        Voucher calldata v = ticket.voucher;
        if (v.user == address(0)) revert CoreInvalidUser();
        if (v.provider != _providerA && v.provider != _providerB) revert CoreInvalidProvider();

        AccountState storage acc = _accounts[v.user];
        if (acc.phase != Phase.Active && acc.phase != Phase.Frozen) {
            revert CoreInvalidPhase(acc.phase);
        }
        if (acc.phase == Phase.Frozen && block.timestamp >= acc.deadline) {
            revert CoreDeadlinePassed();
        }
        if (acc.epoch == 0 || v.epoch != acc.epoch) {
            revert CoreInvalidEpoch(v.epoch, acc.epoch);
        }
        if (v.nonce == 0) revert CoreInvalidNonce();
        if (acc.session == address(0)) revert CoreInvalidSession();

        bytes32 structHash = keccak256(
            abi.encode(
                VOUCHER_TYPEHASH,
                v.user,
                v.provider,
                v.epoch,
                v.nonce,
                v.cumulativeAmount
            )
        );
        bytes32 digest = _typedHash(structHash);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, ticket.signature);
        if (err != ECDSA.RecoverError.NoError || signer != acc.session) {
            revert CoreInvalidSignature();
        }

        uint256 prevSettled = _settled[v.user][acc.epoch][v.provider];
        if (v.cumulativeAmount <= prevSettled) {
            revert CoreStaleVoucher(v.cumulativeAmount, prevSettled);
        }

        delta = v.cumulativeAmount - prevSettled;
        if (acc.balance < delta) {
            revert CoreInsufficientBalance(acc.balance, delta);
        }

        acc.balance -= delta;
        _settled[v.user][acc.epoch][v.provider] = v.cumulativeAmount;

        _token.safeTransfer(v.provider, delta);
        emit VoucherSettled(v.user, v.provider, acc.epoch, v.nonce, v.cumulativeAmount, delta);
    }

    function _markFrozen(address user, uint256 deadline) internal override {
        AccountState storage acc = _accounts[user];
        if (acc.phase != Phase.Active) revert CoreInvalidPhase(acc.phase);
        if (deadline <= block.timestamp) revert CoreInvalidDeadline();
        acc.phase = Phase.Frozen;
        acc.deadline = deadline;
        emit AccountFrozen(user, acc.epoch, deadline);
    }

    function _closeAndRefund(address user) internal override {
        AccountState storage acc = _accounts[user];
        if (acc.phase != Phase.Active && acc.phase != Phase.Frozen) {
            revert CoreInvalidPhase(acc.phase);
        }
        if (acc.phase == Phase.Frozen && block.timestamp < acc.deadline) {
            revert CoreDeadlineNotReached();
        }
        uint256 refund = acc.balance;
        acc.balance = 0;
        acc.phase = Phase.Closed;
        if (refund > 0) {
            _token.safeTransfer(user, refund);
        }
        emit AccountClosed(user, acc.epoch, refund);
    }
}
