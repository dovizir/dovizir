// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MemberRegistry} from "./MemberRegistry.sol";

/// Owner management surface of Coinbase Smart Wallet v1.1 (MultiOwnable).
/// Owners are bytes: abi.encode(address) or abi.encode(x, y) for a passkey.
interface IMultiOwnable {
    function addOwnerPublicKey(bytes32 x, bytes32 y) external;
    function removeOwnerAtIndex(uint256 index, bytes calldata owner) external;
    function ownerAtIndex(uint256 index) external view returns (bytes memory);
    function nextOwnerIndex() external view returns (uint256);
    function isOwnerPublicKey(bytes32 x, bytes32 y) external view returns (bool);
}

/// @title RecoveryModule — sarraf-assisted passkey recovery (v1)
/// @notice A customer who loses their phone gets a new passkey bound to the
/// SAME account (same address, same balance) through their sarraf:
///   1. the member's sarraf calls {initiate} with the new passkey's public key;
///   2. for DELAY (72h) the account can {cancel} from any existing passkey —
///      the RecoveryInitiated event drives the "your account is being
///      recovered" notification, which is the security mechanism;
///   3. after DELAY anyone calls {execute}: the new passkey is added and every
///      OTHER passkey removed (a stolen phone stops working).
/// The module is an address-owner of the account, but its code only ever adds
/// and removes passkey owners — it never calls execute, so recovery can rotate
/// keys and can never move funds.
contract RecoveryModule {
    uint256 public constant DELAY = 72 hours;

    struct Request {
        bytes32 x;
        bytes32 y;
        uint64 readyAt;
        address initiatedBy;
    }

    MemberRegistry public immutable memberRegistry;
    mapping(address => Request) internal _requests;

    event RecoveryInitiated(address indexed account, address indexed sarraf, bytes32 x, bytes32 y, uint64 readyAt);
    event RecoveryCancelled(address indexed account);
    event RecoveryExecuted(address indexed account, bytes32 x, bytes32 y, uint256 removedOwners);

    constructor(MemberRegistry memberRegistry_) {
        require(address(memberRegistry_) != address(0), "Recovery: zero address");
        memberRegistry = memberRegistry_;
    }

    function requestOf(address account) external view returns (Request memory) {
        return _requests[account];
    }

    /// Only the account's own sarraf (its MemberRegistry sponsor) may start a
    /// recovery. A new request replaces a pending one and restarts the clock.
    function initiate(address account, bytes32 x, bytes32 y) external {
        address sarraf = memberRegistry.sarrafOf(account);
        require(sarraf != address(0) && sarraf == msg.sender, "Recovery: not the account's sarraf");
        require(x != bytes32(0) || y != bytes32(0), "Recovery: empty key");
        uint64 readyAt = uint64(block.timestamp + DELAY);
        _requests[account] = Request(x, y, readyAt, msg.sender);
        emit RecoveryInitiated(account, msg.sender, x, y, readyAt);
    }

    /// The account itself (any current passkey, via a userop) vetoes. The
    /// sarraf that initiated may also withdraw its own request.
    function cancel(address account) external {
        Request memory r = _requests[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(msg.sender == account || msg.sender == r.initiatedBy, "Recovery: not allowed");
        delete _requests[account];
        emit RecoveryCancelled(account);
    }

    function execute(address account) external {
        Request memory r = _requests[account];
        require(r.readyAt != 0, "Recovery: no request");
        require(block.timestamp >= r.readyAt, "Recovery: delay not over");
        // The initiating sarraf must still be the account's sarraf.
        require(memberRegistry.sarrafOf(account) == r.initiatedBy, "Recovery: sarraf changed");
        delete _requests[account]; // effects before interactions

        IMultiOwnable acct = IMultiOwnable(account);
        if (!acct.isOwnerPublicKey(r.x, r.y)) acct.addOwnerPublicKey(r.x, r.y);

        // Remove every other PASSKEY owner (64-byte entries). Address owners —
        // this module included — are left alone.
        bytes memory keep = abi.encode(r.x, r.y);
        uint256 n = acct.nextOwnerIndex();
        uint256 removed;
        for (uint256 i; i < n; ++i) {
            bytes memory o = acct.ownerAtIndex(i);
            if (o.length == 64 && keccak256(o) != keccak256(keep)) {
                acct.removeOwnerAtIndex(i, o);
                ++removed;
            }
        }
        emit RecoveryExecuted(account, r.x, r.y, removed);
    }
}
