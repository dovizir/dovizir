// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IReservePool, IIouToken} from "dovizir-acceptance/interfaces/IDovizir.sol";
import {SarrafRegistry} from "./SarrafRegistry.sol";
import {MemberRegistry} from "./MemberRegistry.sol";

interface IUsdt {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Pool-only move of a sarraf's own tranche (see {IouToken.handOut}).
interface IIouHandOut {
    function handOut(address sarraf, address to, uint256 amount) external;
}

/// @title ReservePool — one number per tranche: USDT held == hawala supply
/// @notice Implements the frozen IReservePool. There is no backing separate
/// from hawala and no hawala without an owner: each sarraf's USDT in this pool
/// ALWAYS equals its tranche's supply, held as one number ({backingOf} and
/// {outstandingOf} both return it). There is no free or surplus backing.
///  - {deposit} mints the caller's OWN tranche to the caller, 1:1 (less the
///    deposit charge). It is OPEN to any address (certification
///    requires a 7-day average of the tranche's supply, so gating deposit would
///    deadlock bootstrap) and checkpoints the SarrafRegistry TWAB.
///    Deposit charge: the guard's rate (0.1% at first, 0.3% at most), from the
///    first deposit. It (rounded UP) comes out of the USDT paid in and goes to
///    the {CostTreasury}, which keeps part of it for this sarraf's gas; only
///    the net amount is minted. No swap happens here;
///  - {issue} hands the caller's HELD hawala to its OWN member. A sarraf needs
///    no certification for it, but a suspended one cannot, and its own tranche
///    leaves its wallet only to its members, on every path: {IouToken} asks
///    {checkHandOut} before any transfer out of a tranche's own sarraf;
///  - {redeem} is open to any holder and is the ONLY way USDT comes back: burns
///    tranche IOU, charges the guard's redeem fee (0.2% at first, 0.5% at most;
///    rounds down) to the redeem fee sink (in v1 the {CostTreasury}), releases
///    the rest. A sarraf redeeming its own tranche must wait
///    {REDEEM_LOCK} after its last deposit;
///  - {migrate} moves a holder from ANY sarraf's tranche to a consenting, live
///    one 1:1, at any time the system is not paused, with no fee or charge
///    (supply is unchanged): move the USDT attribution and the tranche. A member
///    of `fromSarraf` leaves it; nobody becomes a member by moving. A sarraf
///    cannot migrate its own tranche (it redeems it, subject to the lock).
/// v1 guard hook (see ProtocolGuard). View-only: it can veto, never move funds.
interface IPoolGuardHook {
    function checkIssue(address sarraf, uint256 newOutstanding) external view;
    function checkRedeem() external view;
    function issuanceFeeBps() external view returns (uint256);
    function redeemFeeBps() external view returns (uint256);
}

/// The redeem fee's recipient: it gets the USDT, then is told the amount.
interface IRedeemSink {
    function recordFee(uint256 fee) external;
}

/// {SarrafRegistry}: isLive is certified, backed above the line, not suspended.
interface ILiveSarraf {
    function isLive(address sarraf) external view returns (bool);
    function isSuspended(address sarraf) external view returns (bool);
}

/// {IouToken.retranche}: move a holder's hawala between tranches, total unchanged.
interface IIouRetranche {
    function balanceOf(address account, uint256 id) external view returns (uint256);
    function retranche(address holder, uint256 fromId, uint256 toId, uint256 amount) external;
}

/// The deposit charge's recipient, told whose deposit paid it.
interface IChargeSink {
    function charged(address sarraf, uint256 amount) external;
}

contract ReservePool is IReservePool {
    /// The redeem fee of an unguarded pool; a guard starts at the same rate.
    uint256 public constant DEFAULT_REDEEM_FEE_BPS = 20;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    IUsdt public immutable usdt;
    IIouToken public immutable iou;
    MemberRegistry public immutable memberRegistry;
    SarrafRegistry public immutable sarrafRegistry;
    /// Receives the redeem fee.
    address public immutable redeemFeeSink;

    /// The one number per tranche: USDT held for it == hawala in existence.
    mapping(address => uint256) internal _supply;
    /// Spot sum of all tranche supply — the SarrafRegistry floor input.
    uint256 public totalDeposits;

    /// A sarraf may redeem its OWN tranche only this long after its last
    /// deposit. Without it, deposit + redeem in one transaction would be a
    /// flash deposit that spikes the spot floor() for the price of the fee —
    /// e.g. front-running someone's evaluate() so it fails and burns their 24h
    /// cooldown. Equal to the evaluate cooldown, so moving the floor costs real
    /// capital held across an evaluation. A sarraf can skip the wait by handing
    /// its hawala to a member of its own (see SECURITY.md); since the minimum
    /// became a fixed amount that gains nothing.
    uint256 public constant REDEEM_LOCK = 24 hours;
    mapping(address => uint64) public lastDepositAt;

    /// Receives the deposit charge (the {CostTreasury}).
    address public feeTreasury;
    /// The toman escrow: a sarraf may put its own hawala there for deals with
    /// its own members (the escrow checks that). Set once; zero = none.
    address public handOutEscrow;

    /// `amount` is the USDT paid in; `amount - fee` was minted.
    event IssuanceFeeCharged(address indexed sarraf, uint256 amount, uint256 fee);

    /// v1: optional guard rails (caps + bounded pause). Zero = unguarded.
    address public immutable deployer;
    IPoolGuardHook public guard;

    constructor(
        IUsdt usdt_,
        IIouToken iou_,
        MemberRegistry memberRegistry_,
        SarrafRegistry sarrafRegistry_,
        address redeemFeeSink_
    ) {
        require(
            address(usdt_) != address(0) && address(iou_) != address(0)
                && address(memberRegistry_) != address(0) && address(sarrafRegistry_) != address(0)
                && redeemFeeSink_ != address(0),
            "ReservePool: zero address"
        );
        usdt = usdt_;
        iou = iou_;
        memberRegistry = memberRegistry_;
        sarrafRegistry = sarrafRegistry_;
        redeemFeeSink = redeemFeeSink_;
        deployer = msg.sender;
    }

    /// @notice v1: one-time wiring of the optional ProtocolGuard.
    function initGuard(address guard_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(address(guard) == address(0), "ReservePool: guard already set");
        require(guard_ != address(0), "ReservePool: zero address");
        guard = IPoolGuardHook(guard_);
    }

    /// @notice v1: one-time wiring of the deposit charge's recipient. Unset, a
    /// non-zero fee makes {deposit} revert rather than leave the fee anywhere.
    function initFeeTreasury(address treasury_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(feeTreasury == address(0), "ReservePool: treasury already set");
        require(treasury_ != address(0), "ReservePool: zero address");
        feeTreasury = treasury_;
    }

    /// @notice v1: one-time wiring of the toman escrow (see {checkHandOut}).
    function initHandOutEscrow(address escrow_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(handOutEscrow == address(0), "ReservePool: escrow already set");
        require(escrow_ != address(0), "ReservePool: zero address");
        handOutEscrow = escrow_;
    }

    // ------------------------------------------------------------------ views

    /// @notice The charge {deposit} would take from `amount` now, rounded UP
    /// (so splitting a deposit never pays less).
    function issuanceFee(uint256 amount) public view returns (uint256) {
        if (address(guard) == address(0)) return 0;
        return (amount * guard.issuanceFeeBps() + BPS_DENOMINATOR - 1) / BPS_DENOMINATOR;
    }

    /// The redeem fee rate in force, in basis points.
    function redeemFeeBps() public view returns (uint256) {
        return address(guard) == address(0) ? DEFAULT_REDEEM_FEE_BPS : guard.redeemFeeBps();
    }

    /// @inheritdoc IReservePool
    function backingOf(address sarraf) external view returns (uint256) {
        return _supply[sarraf];
    }

    /// @inheritdoc IReservePool
    function outstandingOf(address sarraf) external view returns (uint256) {
        return _supply[sarraf];
    }

    /// @dev IDovizir.sol: tranche id = uint256(uint160(sarraf)).
    function trancheId(address sarraf) public pure returns (uint256) {
        return uint256(uint160(sarraf));
    }

    // -------------------------------------------------------------- mutations

    /// @inheritdoc IReservePool
    /// @dev The sarraf cap (if any) applies here, where hawala is created; the
    /// per-wallet cap never does (see {IouToken.mint}). A pause blocks deposits.
    function deposit(uint256 usdtAmount) external {
        require(usdtAmount > 0, "ReservePool: zero amount");
        uint256 fee = issuanceFee(usdtAmount);
        require(fee < usdtAmount, "ReservePool: amount below fee");
        uint256 minted = usdtAmount - fee;
        require(usdt.transferFrom(msg.sender, address(this), usdtAmount), "ReservePool: pull failed");

        uint256 newSupply = _supply[msg.sender] + minted;
        if (address(guard) != address(0)) guard.checkIssue(msg.sender, newSupply);
        _supply[msg.sender] = newSupply;
        totalDeposits += minted;
        lastDepositAt[msg.sender] = uint64(block.timestamp);
        sarrafRegistry.checkpoint(msg.sender, newSupply);

        if (fee > 0) {
            address treasury = feeTreasury;
            require(treasury != address(0), "ReservePool: no fee treasury");
            require(usdt.transfer(treasury, fee), "ReservePool: fee transfer failed");
            // Bookkeeping only (the treasury never swaps here). Not swallowed:
            // a gas estimate must not be able to skip it.
            if (treasury.code.length != 0) IChargeSink(treasury).charged(msg.sender, fee);
            emit IssuanceFeeCharged(msg.sender, usdtAmount, fee);
        }
        emit Deposited(msg.sender, usdtAmount);
        // Last: the mint calls back into a contract recipient.
        iou.mint(msg.sender, trancheId(msg.sender), minted);
    }

    /// @notice Gives `amount` of the caller's HELD hawala to its member `to`.
    /// Nothing is minted: the hawala was created by {deposit}.
    function issue(address to, uint256 amount) external {
        checkHandOut(msg.sender, to);
        require(amount > 0, "ReservePool: zero amount");
        emit Issued(msg.sender, to, amount);
        IIouHandOut(address(iou)).handOut(msg.sender, to, amount);
    }

    /// @notice Reverts unless `sarraf` may move its own tranche to `to` now: it
    /// is not suspended and `to` is its member, certified or not and whatever
    /// its backing (every unit is backed 1:1). To the toman escrow (which pays
    /// a sarraf's own hawala only to its members) it must also be certified and
    /// backed above the line: an uncertified sarraf runs no toman deals.
    /// {IouToken} calls this on every transfer out of a tranche's own sarraf.
    function checkHandOut(address sarraf, address to) public view {
        ILiveSarraf status = ILiveSarraf(address(sarrafRegistry));
        if (to == handOutEscrow && to != address(0)) {
            require(sarrafRegistry.isCertified(sarraf), "ReservePool: caller not certified");
            require(status.isLive(sarraf), "ReservePool: backing too low");
            return;
        }
        require(!status.isSuspended(sarraf), "ReservePool: suspended");
        require(memberRegistry.sarrafOf(to) == sarraf, "ReservePool: not your member");
    }

    /// @inheritdoc IReservePool
    function redeem(address sarraf, uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        if (address(guard) != address(0)) guard.checkRedeem();
        if (msg.sender == sarraf) {
            require(block.timestamp >= uint256(lastDepositAt[sarraf]) + REDEEM_LOCK, "ReservePool: deposit locked");
        }
        // Burn reverts if the caller's tranche balance is insufficient.
        iou.burn(msg.sender, trancheId(sarraf), amount);
        _supply[sarraf] -= amount;
        totalDeposits -= amount;
        sarrafRegistry.checkpoint(sarraf, _supply[sarraf]);

        uint256 fee = (amount * redeemFeeBps()) / BPS_DENOMINATOR; // rounds DOWN (frozen)
        if (fee > 0) {
            require(usdt.transfer(redeemFeeSink, fee), "ReservePool: fee transfer failed");
        }
        IRedeemSink(redeemFeeSink).recordFee(fee);
        require(usdt.transfer(msg.sender, amount - fee), "ReservePool: payout failed");
        emit Redeemed(sarraf, msg.sender, amount, fee);
    }

    /// @inheritdoc IReservePool
    function migrate(address fromSarraf, address toSarraf, uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        // Else a sarraf could move a fresh deposit into another tranche and
        // redeem it there, skipping REDEEM_LOCK.
        require(msg.sender != fromSarraf, "ReservePool: own tranche");
        require(fromSarraf != toSarraf, "ReservePool: same sarraf");
        require(sarrafRegistry.isCertified(toSarraf), "ReservePool: toSarraf not certified");
        require(!ILiveSarraf(address(sarrafRegistry)).isSuspended(toSarraf), "ReservePool: toSarraf suspended");
        require(ILiveSarraf(address(sarrafRegistry)).isLive(toSarraf), "ReservePool: toSarraf backing too low");
        require(sarrafRegistry.isAccepting(toSarraf), "ReservePool: toSarraf not accepting");
        // M1 note: supply == USDT held always, so the from-tranche can never be
        // impaired; the interface's "from-tranche impaired" revert is unreachable.

        require(IIouRetranche(address(iou)).balanceOf(msg.sender, trancheId(fromSarraf)) >= amount, "IouToken: burn exceeds balance");
        _supply[fromSarraf] -= amount;
        sarrafRegistry.checkpoint(fromSarraf, _supply[fromSarraf]);

        // Move the USDT attribution 1:1.
        _supply[toSarraf] += amount;
        // Review G1: migration is issuance into toSarraf's tranche — its cap applies.
        if (address(guard) != address(0)) guard.checkIssue(toSarraf, _supply[toSarraf]);
        sarrafRegistry.checkpoint(toSarraf, _supply[toSarraf]);

        // Ends the old membership and its recovery; starts none (that costs the
        // new sarraf gas, so it is its choice: {MemberRegistry.addMember}).
        memberRegistry.onMove(msg.sender, fromSarraf, toSarraf);
        emit Migrated(msg.sender, fromSarraf, toSarraf, amount);
        // Last: the receiver hook calls back into a contract holder. Not a
        // burn and a mint: the holder's total is unchanged, so no inflow rule
        // (wallet cap, recovery words) may stop a move.
        IIouRetranche(address(iou)).retranche(msg.sender, trancheId(fromSarraf), trancheId(toSarraf), amount);
    }
}
