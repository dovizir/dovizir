// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IReservePool, IIouToken} from "dovizir-acceptance/interfaces/IDovizir.sol";
import {InsuranceFund} from "./InsuranceFund.sol";
import {SarrafRegistry} from "./SarrafRegistry.sol";
import {MemberRegistry} from "./MemberRegistry.sol";

interface IUsdt {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title ReservePool — one number per tranche: USDT held == hawala supply
/// @notice Implements the frozen IReservePool. There is no backing separate
/// from hawala and no hawala without an owner: each sarraf's USDT in this pool
/// ALWAYS equals its tranche's supply, held as one number ({backingOf} and
/// {outstandingOf} both return it). There is no free or surplus backing.
///  - {deposit} mints the caller's OWN tranche to the caller, 1:1 (less the
///    issuance fee once it is active). It is OPEN to any address (certification
///    requires a 7-day average of the tranche's supply, so gating deposit would
///    deadlock bootstrap) and checkpoints the SarrafRegistry TWAB.
///    Issuance fee: 0 until CUMULATIVE network issuance exceeds $10M, then the
///    guard's rate (<= 10 bps), for good. The deposit that crosses the
///    threshold is itself free. Sarrafs first certified within 182 days of
///    deployment that issued more than $100k before activation pay nothing for
///    182 days after it. The fee (rounded UP) comes out of the USDT paid in and
///    goes to the FeeTreasury; only the net amount is minted;
///  - {issue} hands the caller's HELD hawala to its OWN member. A sarraf's own
///    tranche leaves its wallet only while it is certified and only to its
///    members, on every path: {IouToken} asks {checkHandOut} before any
///    transfer out of a tranche's own sarraf;
///  - {redeem} is open to any holder and is the ONLY way USDT comes back: burns
///    tranche IOU, charges the 90 bps fee (rounds down) to the InsuranceFund,
///    releases the rest. A sarraf redeeming its own tranche must wait
///    {REDEEM_LOCK} after its last deposit;
///  - {migrate} moves a holder from a DE-certified sarraf's tranche to a
///    consenting certified one 1:1 (burn old, move the USDT attribution, mint
///    new) and rehomes the holder's membership when sponsored by `fromSarraf`.
///    No issuance fee and no issuance volume: supply is unchanged. A sarraf
///    cannot migrate its own tranche (it redeems it, subject to the lock).
/// v1 guard hook (see ProtocolGuard). View-only: it can veto, never move funds.
/// Pool-only move of a sarraf's own tranche (see {IouToken.handOut}).
interface IIouHandOut {
    function handOut(address sarraf, address to, uint256 amount) external;
}

interface IPoolGuardHook {
    function checkIssue(address sarraf, uint256 newOutstanding) external view;
    function checkRedeem() external view;
    function issuanceFeeBps() external view returns (uint256);
}

contract ReservePool is IReservePool {
    uint256 public constant FEE_BPS = 90;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    IUsdt public immutable usdt;
    IIouToken public immutable iou;
    MemberRegistry public immutable memberRegistry;
    SarrafRegistry public immutable sarrafRegistry;
    InsuranceFund public immutable insuranceFund;

    /// The one number per tranche: USDT held for it == hawala in existence.
    mapping(address => uint256) internal _supply;
    /// Spot sum of all tranche supply — the SarrafRegistry floor input.
    uint256 public totalDeposits;

    /// A sarraf may redeem its OWN tranche only this long after its last
    /// deposit. Without it, deposit + redeem in one transaction would be a
    /// flash deposit that spikes the spot floor() for the price of the fee —
    /// e.g. front-running someone's evaluate() so it fails and burns their 24h
    /// cooldown. Equal to the evaluate cooldown, so moving the floor costs real
    /// capital held across an evaluation. An uncertified sarraf cannot move its
    /// own tranche at all, so it cannot hand it to a second account to skip the
    /// wait; a certified one can, via a member (see SECURITY.md).
    uint256 public constant REDEEM_LOCK = 24 hours;
    mapping(address => uint64) public lastDepositAt;

    /// The fee switches on once {totalIssued} EXCEEDS this.
    uint256 public constant FEE_ACTIVATION_VOLUME = 10_000_000e6;
    /// Early adopter: first certified within EARLY_WINDOW of deployment AND
    /// own issuance before activation EXCEEDS EARLY_VOLUME; exempt for
    /// EXEMPTION_PERIOD from activation.
    uint256 public constant EARLY_WINDOW = 182 days;
    uint256 public constant EARLY_VOLUME = 100_000e6;
    uint256 public constant EXEMPTION_PERIOD = 182 days;

    uint256 public immutable deployedAt;
    /// All-time IOUs minted by {deposit} (never by {migrate}); never decreases.
    uint256 public totalIssued;
    /// Each sarraf's issuance (deposits) before the fee activated (frozen from then on).
    mapping(address => uint256) public issuedBeforeFee;
    /// 0 = not yet. Set once by the deposit that crosses the threshold.
    uint64 public feeActivatedAt;
    /// Receives the issuance fee; pays it out only after its public delay.
    address public feeTreasury;

    /// Not part of the frozen IReservePool (additive v1 events).
    event IssuanceFeeActivated(uint256 totalIssued);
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
        InsuranceFund insuranceFund_
    ) {
        require(
            address(usdt_) != address(0) && address(iou_) != address(0)
                && address(memberRegistry_) != address(0) && address(sarrafRegistry_) != address(0)
                && address(insuranceFund_) != address(0),
            "ReservePool: zero address"
        );
        usdt = usdt_;
        iou = iou_;
        memberRegistry = memberRegistry_;
        sarrafRegistry = sarrafRegistry_;
        insuranceFund = insuranceFund_;
        deployer = msg.sender;
        deployedAt = block.timestamp;
    }

    /// @notice v1: one-time wiring of the optional ProtocolGuard.
    function initGuard(address guard_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(address(guard) == address(0), "ReservePool: guard already set");
        require(guard_ != address(0), "ReservePool: zero address");
        guard = IPoolGuardHook(guard_);
    }

    /// @notice v1: one-time wiring of the issuance fee's recipient. Unset, a
    /// non-zero fee makes {deposit} revert rather than leave the fee anywhere.
    function initFeeTreasury(address treasury_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(feeTreasury == address(0), "ReservePool: treasury already set");
        require(treasury_ != address(0), "ReservePool: zero address");
        feeTreasury = treasury_;
    }

    // ------------------------------------------------------------------ views

    /// @notice Whether `sarraf` is inside its early-adopter exemption now.
    function isFeeExempt(address sarraf) public view returns (bool) {
        uint256 activated = feeActivatedAt;
        return activated != 0 && block.timestamp < activated + EXEMPTION_PERIOD && isEarlyAdopter(sarraf);
    }

    /// @notice Whether `sarraf` meets both early-adopter conditions. Before
    /// activation this can still become true; afterwards it is final.
    function isEarlyAdopter(address sarraf) public view returns (bool) {
        uint256 first = sarrafRegistry.firstCertifiedAt(sarraf);
        return first != 0 && first <= deployedAt + EARLY_WINDOW && issuedBeforeFee[sarraf] > EARLY_VOLUME;
    }

    /// @notice Fee {deposit} would take from `sarraf`'s `amount` now, rounded
    /// UP (so splitting a deposit never pays less).
    function issuanceFee(address sarraf, uint256 amount) public view returns (uint256) {
        if (feeActivatedAt == 0 || address(guard) == address(0) || isFeeExempt(sarraf)) return 0;
        return (amount * guard.issuanceFeeBps() + BPS_DENOMINATOR - 1) / BPS_DENOMINATOR;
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
        // Priced on the state BEFORE this deposit: the crossing one is free.
        uint256 fee = issuanceFee(msg.sender, usdtAmount);
        require(fee < usdtAmount, "ReservePool: amount below fee");
        uint256 minted = usdtAmount - fee;
        require(usdt.transferFrom(msg.sender, address(this), usdtAmount), "ReservePool: pull failed");

        uint256 newSupply = _supply[msg.sender] + minted;
        if (address(guard) != address(0)) guard.checkIssue(msg.sender, newSupply);
        _supply[msg.sender] = newSupply;
        totalDeposits += minted;
        lastDepositAt[msg.sender] = uint64(block.timestamp);
        sarrafRegistry.checkpoint(msg.sender, newSupply);
        _countIssuance(minted);

        if (fee > 0) {
            address treasury = feeTreasury;
            require(treasury != address(0), "ReservePool: no fee treasury");
            require(usdt.transfer(treasury, fee), "ReservePool: fee transfer failed");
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

    /// @notice Reverts unless `sarraf` may move its own tranche to `to` now:
    /// it is certified and `to` is its member. {IouToken} calls this on every
    /// transfer out of a tranche's own sarraf.
    function checkHandOut(address sarraf, address to) public view {
        require(sarrafRegistry.isCertified(sarraf), "ReservePool: caller not certified");
        require(memberRegistry.sarrafOf(to) == sarraf, "ReservePool: not your member");
    }

    /// @dev Genuine new issuance only ({deposit}); one-way activation latch.
    function _countIssuance(uint256 amount) internal {
        uint256 total = totalIssued + amount;
        totalIssued = total;
        if (feeActivatedAt != 0) return;
        issuedBeforeFee[msg.sender] += amount;
        if (total > FEE_ACTIVATION_VOLUME) {
            feeActivatedAt = uint64(block.timestamp);
            emit IssuanceFeeActivated(total);
        }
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

        uint256 fee = (amount * FEE_BPS) / BPS_DENOMINATOR; // rounds DOWN (frozen)
        if (fee > 0) {
            require(usdt.transfer(address(insuranceFund), fee), "ReservePool: fee transfer failed");
        }
        insuranceFund.recordFee(fee);
        require(usdt.transfer(msg.sender, amount - fee), "ReservePool: payout failed");
        emit Redeemed(sarraf, msg.sender, amount, fee);
    }

    /// @inheritdoc IReservePool
    function migrate(address fromSarraf, address toSarraf, uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        // Else a sarraf could move a fresh deposit into another tranche and
        // redeem it there, skipping REDEEM_LOCK.
        require(msg.sender != fromSarraf, "ReservePool: own tranche");
        require(!sarrafRegistry.isCertified(fromSarraf), "ReservePool: fromSarraf still certified");
        require(sarrafRegistry.isCertified(toSarraf), "ReservePool: toSarraf not certified");
        require(sarrafRegistry.isAccepting(toSarraf), "ReservePool: toSarraf not accepting");
        // M1 note: supply == USDT held always, so the from-tranche can never be
        // impaired; the interface's "from-tranche impaired" revert is unreachable.

        // Burn old-tranche IOU (reverts on insufficient holder balance).
        iou.burn(msg.sender, trancheId(fromSarraf), amount);
        _supply[fromSarraf] -= amount;
        sarrafRegistry.checkpoint(fromSarraf, _supply[fromSarraf]);

        // Move the USDT attribution and mint the new tranche 1:1.
        _supply[toSarraf] += amount;
        // Review G1: migration is issuance into toSarraf's tranche — its cap applies.
        if (address(guard) != address(0)) guard.checkIssue(toSarraf, _supply[toSarraf]);
        sarrafRegistry.checkpoint(toSarraf, _supply[toSarraf]);
        iou.mint(msg.sender, trancheId(toSarraf), amount);

        // Open-acceptance rehoming: if the holder is a member sponsored by the
        // failed sarraf, they re-home to the accepting one.
        if (memberRegistry.sarrafOf(msg.sender) == fromSarraf) {
            memberRegistry.rehome(msg.sender, toSarraf);
        }
        emit Migrated(msg.sender, fromSarraf, toSarraf, amount);
    }
}
