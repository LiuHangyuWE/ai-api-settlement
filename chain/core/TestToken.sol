// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title TestToken
/// @notice 两位精度的本地测试 ERC-20 代币（100.00 代币 = 10000 最小单位）。
contract TestToken is ERC20 {
    address public immutable minter;

    error UnauthorizedMinter();
    error ZeroRecipient();

    constructor(address initialHolder, uint256 initialSupply)
        ERC20("AI API Settlement Test Token", "ASET")
    {
        minter = msg.sender;
        if (initialSupply > 0) {
            if (initialHolder == address(0)) revert ZeroRecipient();
            _mint(initialHolder, initialSupply);
        }
    }

    function decimals() public pure override returns (uint8) {
        return 2;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != minter) revert UnauthorizedMinter();
        if (to == address(0)) revert ZeroRecipient();
        _mint(to, amount);
    }
}
