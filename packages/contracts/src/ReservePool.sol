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

/// @title ReservePool — tranche backing, funded-only issuance, redemption, migration
/// @notice Implements the frozen IReservePool:
///  - {deposit} is OPEN to any address (referee interpretation: certification
///    requires a 7-day deposit TWAB, so gating deposit would deadlock
///    bootstrap); every backing change checkpoints the SarrafRegistry TWAB;
///  - {issue} is certification-gated, only to the caller's OWN member, and
///    NEVER exceeds backing (M1 has no unfunded headroom — invariant (b));
///  - {redeem} is open to any holder: burns tranche IOU, charges the 90 bps
///    fee (rounds down) to the InsuranceFund, releases the full amount of
///    backing (net to the holder, fee to the fund);
///  - {migrate} moves a holder from a DE-certified sarraf's tranche to a
///    consenting certified one 1:1 (burn old, move backing attribution, mint
///    new) and rehomes the holder's membership when sponsored by `fromSarraf`.
///  - {withdrawExcess} (v1 addition, audit D-A) returns backing ABOVE
///    outstanding to the depositor at the same 90 bps fee (rounded UP), so it
///    is never a cheaper exit than self-issue-and-redeem. See its natspec.
/// v1 guard hook (see ProtocolGuard). View-only: it can veto, never move funds.
interface IPoolGuardHook {
    function checkIssue(address sarraf, uint256 newOutstanding) external view;
    function checkRedeem() external view;
}

contract ReservePool is IReservePool {
    uint256 public constant FEE_BPS = 90;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    IUsdt public immutable usdt;
    IIouToken public immutable iou;
    MemberRegistry public immutable memberRegistry;
    SarrafRegistry public immutable sarrafRegistry;
    InsuranceFund public immutable insuranceFund;

    mapping(address => uint256) internal _backing;
    mapping(address => uint256) internal _outstanding;
    /// Spot sum of all tranche backing — the SarrafRegistry floor input.
    uint256 public totalDeposits;

    /// Audit D-A: excess backing becomes withdrawable only this long after the
    /// depositor's last deposit. Without it, deposit + withdrawExcess in one
    /// transaction would be a flash deposit that spikes the spot floor() for
    /// free (minus the fee) — e.g. front-running someone's evaluate() so it
    /// fails and burns their 24h cooldown. Equal to the evaluate cooldown, so
    /// moving the floor costs real capital held across an evaluation.
    uint256 public constant WITHDRAW_LOCK = 24 hours;
    mapping(address => uint64) public lastDepositAt;

    /// Not part of the frozen IReservePool (an additive v1 event).
    event ExcessWithdrawn(address indexed sarraf, uint256 amount, uint256 fee);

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
    }

    /// @notice v1: one-time wiring of the optional ProtocolGuard.
    function initGuard(address guard_) external {
        require(msg.sender == deployer, "ReservePool: only deployer");
        require(address(guard) == address(0), "ReservePool: guard already set");
        require(guard_ != address(0), "ReservePool: zero address");
        guard = IPoolGuardHook(guard_);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IReservePool
    function backingOf(address sarraf) external view returns (uint256) {
        return _backing[sarraf];
    }

    /// @inheritdoc IReservePool
    function outstandingOf(address sarraf) external view returns (uint256) {
        return _outstanding[sarraf];
    }

    /// @dev IDovizir.sol: tranche id = uint256(uint160(sarraf)).
    function trancheId(address sarraf) public pure returns (uint256) {
        return uint256(uint160(sarraf));
    }

    // -------------------------------------------------------------- mutations

    /// @inheritdoc IReservePool
    function deposit(uint256 usdtAmount) external {
        require(usdtAmount > 0, "ReservePool: zero amount");
        require(usdt.transferFrom(msg.sender, address(this), usdtAmount), "ReservePool: pull failed");
        _backing[msg.sender] += usdtAmount;
        totalDeposits += usdtAmount;
        lastDepositAt[msg.sender] = uint64(block.timestamp);
        sarrafRegistry.checkpoint(msg.sender, _backing[msg.sender]);
        emit Deposited(msg.sender, usdtAmount);
    }

    /// @inheritdoc IReservePool
    function issue(address to, uint256 amount) external {
        require(sarrafRegistry.isCertified(msg.sender), "ReservePool: caller not certified");
        require(memberRegistry.sarrafOf(to) == msg.sender, "ReservePool: not your member");
        require(amount > 0, "ReservePool: zero amount");
        uint256 newOutstanding = _outstanding[msg.sender] + amount;
        require(newOutstanding <= _backing[msg.sender], "ReservePool: unfunded issuance");
        if (address(guard) != address(0)) guard.checkIssue(msg.sender, newOutstanding);
        _outstanding[msg.sender] = newOutstanding;
        iou.mint(to, trancheId(msg.sender), amount);
        emit Issued(msg.sender, to, amount);
    }

    /// @inheritdoc IReservePool
    function redeem(address sarraf, uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        if (address(guard) != address(0)) guard.checkRedeem();
        // Burn reverts if the caller's tranche balance is insufficient.
        iou.burn(msg.sender, trancheId(sarraf), amount);
        _outstanding[sarraf] -= amount;
        _backing[sarraf] -= amount;
        totalDeposits -= amount;
        sarrafRegistry.checkpoint(sarraf, _backing[sarraf]);

        uint256 fee = (amount * FEE_BPS) / BPS_DENOMINATOR; // rounds DOWN (frozen)
        if (fee > 0) {
            require(usdt.transfer(address(insuranceFund), fee), "ReservePool: fee transfer failed");
        }
        insuranceFund.recordFee(fee);
        require(usdt.transfer(msg.sender, amount - fee), "ReservePool: payout failed");
        emit Redeemed(sarraf, msg.sender, amount, fee);
    }

    /// @notice Excess backing (backing above the caller's outstanding IOUs)
    /// that the caller may withdraw right now. 0 while paused is NOT reflected
    /// here (the call reverts instead); a certified caller is limited to what
    /// keeps its backing at or above the current floor.
    function withdrawableExcessOf(address sarraf) public view returns (uint256) {
        uint256 b = _backing[sarraf];
        uint256 o = _outstanding[sarraf];
        if (b <= o) return 0;
        if (block.timestamp < uint256(lastDepositAt[sarraf]) + WITHDRAW_LOCK) return 0;
        uint256 excess = b - o;
        if (!sarrafRegistry.isCertified(sarraf)) return excess;
        // Withdrawing `x` lowers totalDeposits too, so the floor after it is
        // min((T - x) / 5, CAP). Keep b - x >= that floor: solve for the max x.
        uint256 keep = _certifiedKeep(b);
        if (b <= keep) return 0;
        uint256 room = b - keep;
        return room < excess ? room : excess;
    }

    /// @notice Withdraw `amount` of excess backing (audit D-A, v1 addition).
    /// Rules, in order of precedence:
    ///  1. never below outstanding: backing >= outstanding holds after the
    ///     call, for every sarraf, always (the funded-only invariant);
    ///  2. the same 90 bps fee as redeem goes to the InsuranceFund, rounded UP
    ///     (so it is never cheaper than self-issue-and-redeem, and dust cannot
    ///     skip it); the caller receives `amount - fee`;
    ///  3. a CERTIFIED caller may not withdraw below the floor as it stands
    ///     after the withdrawal (nor below MIN_ENTRY_TWAB, mirroring the A1 entry rule): certification means "holds at least the
    ///     floor", and this path never creates a certified-but-thin sarraf.
    ///     Uncertified / decertified depositors can withdraw all of the excess;
    ///  4. only after WITHDRAW_LOCK since the caller's last deposit;
    ///  5. blocked while the guard is paused, exactly like redeem: the pause
    ///     exists to freeze value movement while a bug in the books is
    ///     investigated, and this exit reads only those books. It is bounded
    ///     (72h max), so it can delay but never trap.
    /// The TWAB checkpoint is updated like any other backing change.
    function withdrawExcess(uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        if (address(guard) != address(0)) guard.checkRedeem();
        require(block.timestamp >= uint256(lastDepositAt[msg.sender]) + WITHDRAW_LOCK, "ReservePool: deposit locked");
        uint256 b = _backing[msg.sender];
        require(amount <= b - _outstanding[msg.sender], "ReservePool: exceeds excess");
        uint256 newBacking = b - amount;
        _backing[msg.sender] = newBacking;
        totalDeposits -= amount;
        if (sarrafRegistry.isCertified(msg.sender)) {
            // floor() reads the already-reduced totalDeposits. MIN_ENTRY_TWAB
            // mirrors the A1 entry rule: this path never leaves a certified
            // sarraf on less than it would need to certify today.
            require(
                newBacking >= sarrafRegistry.MIN_ENTRY_TWAB() && newBacking >= sarrafRegistry.floor(),
                "ReservePool: certified backing below floor"
            );
        }
        sarrafRegistry.checkpoint(msg.sender, newBacking);

        uint256 fee = withdrawFee(amount);
        require(usdt.transfer(address(insuranceFund), fee), "ReservePool: fee transfer failed");
        insuranceFund.recordFee(fee);
        require(usdt.transfer(msg.sender, amount - fee), "ReservePool: payout failed");
        emit ExcessWithdrawn(msg.sender, amount, fee);
    }

    /// @notice Fee {withdrawExcess} charges on `amount`: 90 bps rounded UP.
    function withdrawFee(uint256 amount) public pure returns (uint256) {
        return (amount * FEE_BPS + BPS_DENOMINATOR - 1) / BPS_DENOMINATOR;
    }

    /// @inheritdoc IReservePool
    function migrate(address fromSarraf, address toSarraf, uint256 amount) external {
        require(amount > 0, "ReservePool: zero amount");
        require(!sarrafRegistry.isCertified(fromSarraf), "ReservePool: fromSarraf still certified");
        require(sarrafRegistry.isCertified(toSarraf), "ReservePool: toSarraf not certified");
        require(sarrafRegistry.isAccepting(toSarraf), "ReservePool: toSarraf not accepting");
        // M1 note: with funded-only issuance the from-tranche can never be
        // impaired through the public surface (backing >= outstanding always),
        // so the interface's "from-tranche impaired" revert is unreachable.

        // Burn old-tranche IOU (reverts on insufficient holder balance).
        iou.burn(msg.sender, trancheId(fromSarraf), amount);
        _outstanding[fromSarraf] -= amount;
        _backing[fromSarraf] -= amount;
        sarrafRegistry.checkpoint(fromSarraf, _backing[fromSarraf]);

        // Move backing attribution and mint the new tranche 1:1.
        _backing[toSarraf] += amount;
        _outstanding[toSarraf] += amount;
        // Review G1: migration is issuance into toSarraf's tranche — its cap applies.
        if (address(guard) != address(0)) guard.checkIssue(toSarraf, _outstanding[toSarraf]);
        sarrafRegistry.checkpoint(toSarraf, _backing[toSarraf]);
        iou.mint(msg.sender, trancheId(toSarraf), amount);

        // Open-acceptance rehoming: if the holder is a member sponsored by the
        // failed sarraf, they re-home to the accepting one.
        if (memberRegistry.sarrafOf(msg.sender) == fromSarraf) {
            memberRegistry.rehome(msg.sender, toSarraf);
        }
        emit Migrated(msg.sender, fromSarraf, toSarraf, amount);
    }

    // ------------------------------------------------------------- internals

    /// @dev Smallest backing a certified sarraf with backing `b` must keep so
    /// that, after withdrawing `x = b - keep`, keep >= floor(T - x) and
    /// keep >= MIN_ENTRY_TWAB (the A1 entry rule, mirrored). With others = T - b and
    /// floor(T') = min(T' / 5, CAP) in integer division:
    ///   (others + keep) / 5 <= keep  <=>  4·keep >= others - 4,
    /// so keep = ceil((others - 4) / 4) = (others - 1) / 4, capped at CAP.
    function _certifiedKeep(uint256 b) internal view returns (uint256) {
        uint256 cap = sarrafRegistry.FLOOR_CAP();
        uint256 others = totalDeposits - b;
        uint256 k = others == 0 ? 0 : (others - 1) / 4;
        if (k > cap) k = cap;
        uint256 minEntry = sarrafRegistry.MIN_ENTRY_TWAB();
        return k < minEntry ? minEntry : k;
    }
}
