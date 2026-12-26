// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {SarrafRegistry} from "./SarrafRegistry.sol";

/// @title ProtocolGuard — v1 mainnet guard rails (caps + bounded pause)
/// @notice Real USDT on unaudited contracts: the maintainer can bound exposure
/// with caps, and an emergency pause buys reaction time. Consulted by IouToken (every balance
/// increase) and ReservePool (deposit / migrate / redeem) when wired; an unwired system
/// behaves exactly as before.
///
/// Design rules:
///  - a cap of type(uint256).max means no limit; DeployV1 deploys with both
///    default caps unlimited;
///  - caps limit INFLOW only. Sending out, and redeeming, are never blocked by
///    a cap — lowering a cap can never trap anyone's money;
///  - the pause is BOUNDED: at most PAUSE_MAX per pause, and a new pause only
///    after COOLDOWN from the end of the last one. The maintainer can slow the
///    system to react to a bug; it can never freeze holders indefinitely;
///  - certified sarrafs are exempt from the wallet cap (they hold float);
///    their supply is bounded by the sarraf cap instead, if one is set. A
///    deposit is never blocked by a wallet cap (see IouToken.mint).
///
/// Issuance fee RATE (maintainer revenue). WHETHER it is charged is decided by
/// the ReservePool from network volume alone (see {ReservePool.deposit}); the
/// rate here starts at its ceiling, 10 bps, and the maintainer can only lower
/// it (to 0 if they wish). No key can ever raise it, not even back.
contract ProtocolGuard {
    uint256 public constant PAUSE_MAX = 72 hours;
    uint256 public constant COOLDOWN = 7 days;
    /// The issuance fee's ceiling and initial rate: 0.1%.
    uint256 public constant MAX_ISSUANCE_FEE_BPS = 10;

    address public immutable maintainer;
    SarrafRegistry public immutable sarrafRegistry;

    uint256 public defaultWalletCap;
    uint256 public defaultSarrafCap;
    /// 0 = use the default. Overrides are absolute caps (may be above or below).
    mapping(address => uint256) internal _walletCap;
    mapping(address => uint256) internal _sarrafCap;

    /// Timestamp the current/last pause ends (0 = never paused).
    uint64 public pausedUntil;

    /// The rate the ReservePool applies once the fee is active.
    uint256 public issuanceFeeBps = MAX_ISSUANCE_FEE_BPS;

    event IssuanceFeeLowered(uint256 bps);
    event DefaultWalletCapSet(uint256 cap);
    event DefaultSarrafCapSet(uint256 cap);
    event WalletCapSet(address indexed account, uint256 cap);
    event SarrafCapSet(address indexed sarraf, uint256 cap);
    event Paused(uint64 until);
    event Unpaused();

    modifier onlyMaintainer() {
        require(msg.sender == maintainer, "Guard: not maintainer");
        _;
    }

    constructor(address maintainer_, SarrafRegistry sarrafRegistry_, uint256 walletCap_, uint256 sarrafCap_) {
        require(maintainer_ != address(0) && address(sarrafRegistry_) != address(0), "Guard: zero address");
        maintainer = maintainer_;
        sarrafRegistry = sarrafRegistry_;
        defaultWalletCap = walletCap_;
        defaultSarrafCap = sarrafCap_;
        emit DefaultWalletCapSet(walletCap_);
        emit DefaultSarrafCapSet(sarrafCap_);
    }

    // ------------------------------------------------------------------ views

    function paused() public view returns (bool) {
        return block.timestamp < pausedUntil;
    }

    function walletCapOf(address account) public view returns (uint256) {
        uint256 c = _walletCap[account];
        return c == 0 ? defaultWalletCap : c;
    }

    function sarrafCapOf(address sarraf) public view returns (uint256) {
        uint256 c = _sarrafCap[sarraf];
        return c == 0 ? defaultSarrafCap : c;
    }

    // ------------------------------------------------------------ hook checks

    /// Called by IouToken whenever `to`'s balance increases (mint or transfer).
    /// `newTotal` is `to`'s balance summed across all tranches, after the move.
    function checkInflow(address to, uint256 newTotal) external view {
        require(!paused(), "Guard: paused");
        if (sarrafRegistry.isCertified(to)) return;
        require(newTotal <= walletCapOf(to), "Guard: wallet cap");
    }

    /// Called by IouToken on every outbound move (transfer). Pause only.
    function checkOutflow() external view {
        require(!paused(), "Guard: paused");
    }

    /// Called by ReservePool.deposit / migrate with the tranche supply after it.
    function checkIssue(address sarraf, uint256 newOutstanding) external view {
        require(!paused(), "Guard: paused");
        require(newOutstanding <= sarrafCapOf(sarraf), "Guard: sarraf cap");
    }

    /// Called by ReservePool.redeem. Pause only — caps never block exits.
    function checkRedeem() external view {
        require(!paused(), "Guard: paused");
    }

    // ------------------------------------------------------------- admin

    function setDefaultWalletCap(uint256 cap) external onlyMaintainer {
        defaultWalletCap = cap;
        emit DefaultWalletCapSet(cap);
    }

    function setDefaultSarrafCap(uint256 cap) external onlyMaintainer {
        defaultSarrafCap = cap;
        emit DefaultSarrafCapSet(cap);
    }

    /// cap = 0 resets the account to the default.
    function setWalletCap(address account, uint256 cap) external onlyMaintainer {
        _walletCap[account] = cap;
        emit WalletCapSet(account, cap);
    }

    /// cap = 0 resets the sarraf to the default.
    function setSarrafCap(address sarraf, uint256 cap) external onlyMaintainer {
        _sarrafCap[sarraf] = cap;
        emit SarrafCapSet(sarraf, cap);
    }

    /// Lower the issuance fee, at once and for good.
    function lowerIssuanceFee(uint256 bps) external onlyMaintainer {
        require(bps < issuanceFeeBps, "Guard: not a decrease");
        issuanceFeeBps = bps;
        emit IssuanceFeeLowered(bps);
    }

    function pause() external onlyMaintainer {
        require(!paused(), "Guard: already paused");
        require(pausedUntil == 0 || block.timestamp >= uint256(pausedUntil) + COOLDOWN, "Guard: cooldown");
        pausedUntil = uint64(block.timestamp + PAUSE_MAX);
        emit Paused(pausedUntil);
    }

    /// Ends the pause early; the cooldown then runs from now.
    function unpause() external onlyMaintainer {
        require(paused(), "Guard: not paused");
        pausedUntil = uint64(block.timestamp);
        emit Unpaused();
    }
}
