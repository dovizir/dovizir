// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IClaimsFund {
    function payClaim(address victim, uint256 amount) external;
    function usdt() external view returns (address);
}

interface IFeeToken {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title FeeTreasury — the InsuranceFund's payer in v1 (review D1)
/// @notice v1 has no NoteVault, and the InsuranceFund pays out only to its
/// one-time-set `noteVault` slot. Pointing that slot at the burn address would
/// lock every 0.9% fee forever; pointing it at the maintainer directly would
/// let one key empty the fund instantly. This contract sits in the slot
/// instead: the maintainer PROPOSES a payout, it is public for DELAY (7 days)
/// — enough for sarrafs and users to see it and object — and only then can
/// anyone execute it. The maintainer can cancel its own proposal.
///
/// It also HOLDS the ReservePool's issuance fees (plain USDT transferred here,
/// outside the fund and its 50/50 books). They leave the same way:
/// {proposeFees}, the same delay, then {execute}.
contract FeeTreasury {
    uint256 public constant DELAY = 7 days;

    struct Payout {
        address to;
        uint96 amount;
        uint64 readyAt; // 0 = none / done
    }

    address public immutable maintainer;
    address public immutable deployer;
    IClaimsFund public fund; // set once, by the deployer, in the same deployment
    Payout[] internal _payouts;
    /// Payout `id` pays from this contract's own balance, not from the fund.
    mapping(uint256 => bool) public fromFees;

    event PayoutProposed(uint256 indexed id, address indexed to, uint256 amount, uint64 readyAt, string reason);
    event PayoutCancelled(uint256 indexed id);
    event PayoutExecuted(uint256 indexed id, address indexed to, uint256 amount);

    constructor(address maintainer_) {
        require(maintainer_ != address(0), "Treasury: zero address");
        maintainer = maintainer_;
        deployer = msg.sender;
    }

    modifier onlyMaintainer() {
        require(msg.sender == maintainer, "Treasury: not maintainer");
        _;
    }

    /// The fund is deployed after this contract (it takes this address in its
    /// init), so the link is made once afterwards.
    function setFund(address fund_) external {
        require(msg.sender == deployer, "Treasury: not deployer");
        require(address(fund) == address(0), "Treasury: fund already set");
        require(fund_ != address(0), "Treasury: zero address");
        fund = IClaimsFund(fund_);
    }

    function payoutOf(uint256 id) external view returns (Payout memory) {
        return _payouts[id];
    }

    function payoutCount() external view returns (uint256) {
        return _payouts.length;
    }

    function propose(address to, uint96 amount, string calldata reason) public onlyMaintainer returns (uint256 id) {
        require(to != address(0) && amount > 0, "Treasury: bad payout");
        uint64 readyAt = uint64(block.timestamp + DELAY);
        id = _payouts.length;
        _payouts.push(Payout(to, amount, readyAt));
        emit PayoutProposed(id, to, amount, readyAt, reason);
    }

    /// Propose paying out issuance fees held here.
    function proposeFees(address to, uint96 amount, string calldata reason)
        external
        onlyMaintainer
        returns (uint256 id)
    {
        id = propose(to, amount, reason);
        fromFees[id] = true;
    }

    function cancel(uint256 id) external onlyMaintainer {
        require(_payouts[id].readyAt != 0, "Treasury: no payout");
        delete _payouts[id];
        emit PayoutCancelled(id);
    }

    /// Anyone, after the delay.
    function execute(uint256 id) external {
        Payout memory p = _payouts[id];
        require(p.readyAt != 0, "Treasury: no payout");
        require(block.timestamp >= p.readyAt, "Treasury: delay not over");
        delete _payouts[id];
        if (fromFees[id]) {
            require(IFeeToken(fund.usdt()).transfer(p.to, p.amount), "Treasury: transfer failed");
        } else {
            fund.payClaim(p.to, p.amount);
        }
        emit PayoutExecuted(id, p.to, p.amount);
    }
}
