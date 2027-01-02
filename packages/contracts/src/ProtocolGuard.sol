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
///    deposit is never blocked by a wallet cap (see IouToken.mint). Nor is a
///    protocol contract on the token's holding list (the escrows, the sealed
///    payments), nor what such a contract pays out (see IouToken._guardInflow):
///    a payment made through one can take a wallet above its cap.
///
/// Deposit charge RATE (it pays network fees and running costs, see
/// {CostTreasury}). The ReservePool takes it from the first deposit. It starts
/// at 0.1% and can never exceed 0.3%. Lowering it is immediate; raising it
/// takes effect only {FEE_NOTICE} after it is announced on chain.
///
/// Redeem fee RATE (it goes to the {CostTreasury}): 0.2% at first, never above
/// 0.5%, changed the same way.
contract ProtocolGuard {
    uint256 public constant PAUSE_MAX = 72 hours;
    uint256 public constant COOLDOWN = 7 days;
    /// The deposit charge: 0.1% at first, 0.3% at most.
    uint256 public constant INITIAL_ISSUANCE_FEE_BPS = 10;
    uint256 public constant MAX_ISSUANCE_FEE_BPS = 30;
    /// The redeem fee: 0.2% at first, 0.5% at most.
    uint256 public constant INITIAL_REDEEM_FEE_BPS = 20;
    uint256 public constant MAX_REDEEM_FEE_BPS = 50;
    /// Notice before a higher rate applies.
    uint256 public constant FEE_NOTICE = 30 days;

    address public immutable maintainer;
    SarrafRegistry public immutable sarrafRegistry;

    uint256 public defaultWalletCap;
    uint256 public defaultSarrafCap;
    /// 0 = use the default. Overrides are absolute caps (may be above or below).
    mapping(address => uint256) internal _walletCap;
    mapping(address => uint256) internal _sarrafCap;

    /// Timestamp the current/last pause ends (0 = never paused).
    uint64 public pausedUntil;
    /// When that pause began, and the length of every pause before it.
    uint64 internal _pausedAt;
    uint128 internal _pausedBefore;

    /// The rate before any announced raise takes effect (see {issuanceFeeBps}).
    uint256 internal _feeBps = INITIAL_ISSUANCE_FEE_BPS;
    /// An announced raise and when it applies (0 = none announced).
    uint256 public pendingFeeBps;
    uint64 public pendingFeeAt;

    /// As {_feeBps}, {pendingFeeBps} and {pendingFeeAt}, for the redeem fee.
    uint256 internal _redeemBps = INITIAL_REDEEM_FEE_BPS;
    uint256 public pendingRedeemBps;
    uint64 public pendingRedeemAt;

    event RedeemFeeLowered(uint256 bps);
    event RedeemFeeRaiseScheduled(uint256 bps, uint64 effectiveAt);
    event IssuanceFeeLowered(uint256 bps);
    event IssuanceFeeRaiseScheduled(uint256 bps, uint64 effectiveAt);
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

    /// Seconds the protocol has been paused so far, over all pauses. A clock
    /// that must stand still during a pause subtracts the difference (see
    /// {TomanEscrow.dueAt}).
    function pausedSeconds() public view returns (uint256) {
        uint256 end = paused() ? block.timestamp : pausedUntil;
        return _pausedBefore + (end - _pausedAt);
    }

    function walletCapOf(address account) public view returns (uint256) {
        uint256 c = _walletCap[account];
        return c == 0 ? defaultWalletCap : c;
    }

    function sarrafCapOf(address sarraf) public view returns (uint256) {
        uint256 c = _sarrafCap[sarraf];
        return c == 0 ? defaultSarrafCap : c;
    }

    /// The rate the ReservePool applies now.
    function issuanceFeeBps() public view returns (uint256) {
        return pendingFeeAt != 0 && block.timestamp >= pendingFeeAt ? pendingFeeBps : _feeBps;
    }

    /// The redeem fee rate the ReservePool applies now.
    function redeemFeeBps() public view returns (uint256) {
        return pendingRedeemAt != 0 && block.timestamp >= pendingRedeemAt ? pendingRedeemBps : _redeemBps;
    }

    // ------------------------------------------------------------ hook checks

    /// Called by IouToken whenever `to`'s balance increases (mint or transfer),
    /// except by a payout from a contract on its holding list.
    /// `newTotal` is `to`'s balance summed across all tranches, after the move.
    function checkInflow(address to, uint256 newTotal) external view {
        require(!paused(), "Guard: paused");
        if (sarrafRegistry.isCertified(to)) return;
        if (newTotal <= walletCapOf(to)) return;
        require(_holdsForOthers(to), "Guard: wallet cap");
    }

    /// A protocol contract on the token's holding list (the shop escrow) holds
    /// many people's hawala: a wallet cap must not throttle it. Asked of the
    /// caller, which is the token; a caller without the list says no.
    function _holdsForOthers(address to) internal view returns (bool) {
        (bool ok, bytes memory ret) =
            msg.sender.staticcall(abi.encodeWithSignature("holdingExempt(address)", to));
        return ok && ret.length == 32 && abi.decode(ret, (bool));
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

    /// Lower the rate at once. Also drops any announced raise.
    function lowerIssuanceFee(uint256 bps) external onlyMaintainer {
        require(bps < issuanceFeeBps(), "Guard: not a decrease");
        _feeBps = bps;
        (pendingFeeBps, pendingFeeAt) = (0, 0);
        emit IssuanceFeeLowered(bps);
    }

    /// Announce a higher rate; it applies {FEE_NOTICE} from now. A new
    /// announcement replaces the last one and restarts the notice.
    function raiseIssuanceFee(uint256 bps) external onlyMaintainer {
        uint256 current = issuanceFeeBps();
        require(bps > current && bps <= MAX_ISSUANCE_FEE_BPS, "Guard: bad raise");
        _feeBps = current;
        pendingFeeBps = bps;
        pendingFeeAt = uint64(block.timestamp + FEE_NOTICE);
        emit IssuanceFeeRaiseScheduled(bps, pendingFeeAt);
    }

    /// Lower the redeem fee at once. Also drops any announced raise.
    function lowerRedeemFee(uint256 bps) external onlyMaintainer {
        require(bps < redeemFeeBps(), "Guard: not a decrease");
        _redeemBps = bps;
        (pendingRedeemBps, pendingRedeemAt) = (0, 0);
        emit RedeemFeeLowered(bps);
    }

    /// Announce a higher redeem fee; it applies {FEE_NOTICE} from now.
    function raiseRedeemFee(uint256 bps) external onlyMaintainer {
        uint256 current = redeemFeeBps();
        require(bps > current && bps <= MAX_REDEEM_FEE_BPS, "Guard: bad raise");
        _redeemBps = current;
        pendingRedeemBps = bps;
        pendingRedeemAt = uint64(block.timestamp + FEE_NOTICE);
        emit RedeemFeeRaiseScheduled(bps, pendingRedeemAt);
    }

    function pause() external onlyMaintainer {
        require(!paused(), "Guard: already paused");
        require(pausedUntil == 0 || block.timestamp >= uint256(pausedUntil) + COOLDOWN, "Guard: cooldown");
        _pausedBefore += pausedUntil - _pausedAt;
        _pausedAt = uint64(block.timestamp);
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
