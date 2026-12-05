// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MemberRegistry} from "./MemberRegistry.sol";

/// @title HandleRegistry — handles so a QR never carries a wallet address
/// @notice Members claim one handle for their own account; anyone resolves it.
/// The member's sarraf can revoke (impersonation). A released or revoked handle
/// is RETIRED forever: a printed sticker can stop working, but can never start
/// paying someone else.
contract HandleRegistry {
    MemberRegistry public immutable memberRegistry;

    mapping(bytes32 => address) internal _owner; // keccak(handle) => account
    mapping(bytes32 => bool) public retired;
    mapping(address => string) internal _handleOf;

    event HandleClaimed(address indexed account, string handle);
    event HandleReleased(address indexed account, string handle, address indexed by);

    constructor(MemberRegistry memberRegistry_) {
        require(address(memberRegistry_) != address(0), "Handle: zero address");
        memberRegistry = memberRegistry_;
    }

    /// Resolves only to a CURRENT member: a handle orphaned by removeMember
    /// (which no sarraf can then revoke) stops taking payments (review F6).
    function resolve(string calldata handle) external view returns (address) {
        address a = _owner[keccak256(bytes(handle))];
        return a != address(0) && memberRegistry.isMember(a) ? a : address(0);
    }

    function handleOf(address account) external view returns (string memory) {
        return _handleOf[account];
    }

    function claim(string calldata handle) external {
        require(memberRegistry.isMember(msg.sender), "Handle: not a member");
        require(bytes(_handleOf[msg.sender]).length == 0, "Handle: account has a handle");
        require(isValid(handle), "Handle: invalid");
        bytes32 key = keccak256(bytes(handle));
        require(_owner[key] == address(0) && !retired[key], "Handle: unavailable");
        _owner[key] = msg.sender;
        _handleOf[msg.sender] = handle;
        emit HandleClaimed(msg.sender, handle);
    }

    function release() external {
        _retire(msg.sender);
    }

    /// The member's own sarraf can take a handle away (e.g. brand impersonation).
    function revoke(address account) external {
        require(memberRegistry.sarrafOf(account) == msg.sender, "Handle: not the member's sarraf");
        _retire(account);
    }

    function _retire(address account) internal {
        string memory h = _handleOf[account];
        require(bytes(h).length != 0, "Handle: none");
        bytes32 key = keccak256(bytes(h));
        delete _owner[key];
        retired[key] = true;
        delete _handleOf[account];
        emit HandleReleased(account, h, msg.sender);
    }

    /// 3–32 chars of [a-z0-9-]; no leading, trailing or doubled hyphen.
    function isValid(string calldata handle) public pure returns (bool) {
        bytes calldata b = bytes(handle);
        if (b.length < 3 || b.length > 32) return false;
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c == 0x2d;
            if (!ok) return false;
            if (c == 0x2d && (i == 0 || i == b.length - 1 || b[i - 1] == 0x2d)) return false;
        }
        return true;
    }
}
