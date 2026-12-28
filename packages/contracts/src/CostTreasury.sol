// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ITreasuryToken {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// The paymaster's side of a sarraf's gas tank.
interface IGasTanks {
    function lockedOf(address sarraf) external view returns (uint256);
    function depositLocked(address sarraf) external payable;
}

/// The immutable price reference ({TwapPriceRef}; a fixed rate on test chains).
interface IPriceRef {
    function minCelo(uint256 usdtAmount) external view returns (uint256);
    function celoToUsdt(uint256 celoAmount) external view returns (uint256);
}

interface ITreasurySwap {
    function swap(uint256 usdtIn, uint256 minOut, address recipient) external returns (uint256);
}

interface IMemberCount {
    function memberCount(address sarraf) external view returns (uint256);
}

/// What the vote on a cost claim reads from the SarrafRegistry.
interface ISarrafBacking {
    function firstCertifiedAt(address sarraf) external view returns (uint64);
    function twabAt(address sarraf, uint256 time) external view returns (uint256);
    function totalTwab() external view returns (uint256);
    function standingCount(uint256 since) external view returns (uint256);
    function wasStanding(address sarraf, uint256 at, uint256 since) external view returns (bool);
}

/// @title CostTreasury — deposit charges, redeem fees and donations, run at cost
/// @notice Holds USDT from the ReservePool's deposit charge and redeem fee, and
/// from donations. A redeem fee is simply added to the funds.
///  - A charge first tops up the paying sarraf's own gas: up to {REFILL_TARGET}
///    plus {RESERVE_PER_MEMBER} per member is set aside as its {gasCredit} and
///    later bought as LOCKED CELO by {refill} (anyone; never during a deposit).
///    The CELO actually received is checked against the immutable {priceRef},
///    so a replaced swap cannot keep the money;
///  - running costs reach the maintainer only through a public CLAIM: an amount,
///    a document's hash and link, and a short text. There is no fixed cap.
///  - VOTING IS OFF AT DEPLOY: a claim is then only published, waits
///    {VOTING_PERIOD} and is approved; nothing can reject it. The maintainer can
///    switch voting on once, for good ({enableVoting}), for claims filed from
///    then on. For those:
///    Any sarraf that has EVER been certified may vote NO for {VOTING_PERIOD},
///    weighted by its backing averaged over the window before the claim was
///    filed. Its standing at the time of voting does not matter, so no
///    suspension, floor change or movement of hawala can switch the vote off. It is
///    REJECTED if "no" is more than one third ({REJECT_DIVISOR}) of all
///    backing, OR if more than half of the long-standing sarrafs, counted one
///    each, vote no; otherwise it is approved, so silence passes. Long-standing:
///    certified and backed above the line for {LONG_STANDING} when the claim
///    was filed (short dips within {SarrafRegistry.STANDING_GRACE} aside), and
///    not suspended then. With fewer than {MIN_STANDING} of them the count is
///    off. Money lent for a week cannot make "no" unreachable through it; money
///    held for the whole 98 days can buy seats in the count. A rejected claim is
///    never paid or owed; it can only be filed again, for a new vote. Approved
///    claims are paid oldest first ({payClaims}, anyone); what cannot be paid
///    stays owed;
///  - what exceeds the last year's approved claims (at least {MIN_RESERVE}) plus
///    everything still owed goes to the published charity list by its shares
///    ({distribute}, anyone). A new list applies 30 days after it is published.
///    The list's governor can be replaced exactly once;
///  - donations and the maintainer's declared unpaid work are public events.
///    Nothing is ever paid back to a donor or for declared unpaid work.
contract CostTreasury {
    uint256 public constant NOTICE = 30 days;
    uint256 public constant VOTING_PERIOD = 7 days;
    /// At most this many claims are filed in any {VOTING_PERIOD}, so voters
    /// can keep up (withdrawn ones count too).
    uint256 public constant MAX_OPEN_CLAIMS = 5;
    /// A claim is rejected if "no" is MORE than 1/REJECT_DIVISOR of all backing.
    uint256 public constant REJECT_DIVISOR = 3;
    uint256 public constant MIN_RESERVE = 100_000e6;
    /// The one-each count: how long a sarraf must have stood, and how many
    /// such sarrafs there must be for the count to apply.
    uint256 public constant LONG_STANDING = 90 days;
    uint256 public constant MIN_STANDING = 3;
    uint256 public constant MAX_TEXT = 200;
    uint256 public constant REFILL_TARGET = 5e6;
    uint256 public constant RESERVE_PER_MEMBER = 100_000; // 0.10 USDT
    /// However many members a sarraf lists, no more of its charges go to gas.
    uint256 public constant MAX_TARGET = 50e6;
    uint256 public constant MIN_REFILL = 500_000;
    uint256 public constant MAX_CHARITIES = 20;
    uint256 internal constant BPS = 10_000;

    struct Charity {
        address wallet;
        uint16 shareBps;
        string name;
    }

    struct Claim {
        uint64 filedAt;
        bool withdrawn;
        bool votable; // filed with voting on
        uint32 standing; // long-standing sarrafs when filed
        uint32 noStanding; // how many of them voted no
        uint256 amount;
        uint256 paid;
        uint256 no;
        uint256 totalBacking; // all backing, averaged, when filed
        bytes32 docHash;
        string link;
        string note;
    }

    ITreasuryToken public immutable usdt;
    IMemberCount public immutable members;
    ISarrafBacking public immutable sarrafs;
    /// Zero on a chain with no price: nothing is then set aside for gas.
    IPriceRef public immutable priceRef;
    address public immutable maintainer;
    address public immutable deployer;

    address public reservePool; // set once
    IGasTanks public tanks; // set once
    /// The swap {refill} buys CELO with; a change waits {NOTICE}.
    address public currentSwap;
    address public pendingSwap;
    uint64 public pendingSwapAt;

    /// Claims in the order filed, which is also the order their votes end.
    Claim[] internal _claims;
    /// Every claim before this one is finished: paid, rejected or withdrawn.
    uint256 public firstOpenClaim;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    bool internal _busy;
    /// Whether claims filed from now on can be voted down. Never goes back.
    bool public votingEnabled;

    mapping(address => uint256) public gasCredit;
    uint256 public totalGasCredit;

    address public governor;
    bool public governorReplaced;
    Charity[] internal _list;
    Charity[] internal _pendingList;
    uint64 public pendingListAt;
    /// A charity share the token refused to send (send with {claim}).
    mapping(address => uint256) public owed;
    uint256 public totalOwed;

    uint256 public totalCharged;
    uint256 public totalRedeemFees;
    uint256 public totalDonated;
    uint256 public totalPaidForCosts;
    uint256 public totalToCharity;
    uint256 public totalSacrificed;

    event Charged(address indexed sarraf, uint256 amount, uint256 toGas);
    event Refilled(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount);
    event RedeemFeeReceived(uint256 amount);
    event VotingEnabled();
    event Donated(address indexed from, uint256 amount, string note);
    event SacrificeRecorded(uint256 amount, string note);
    event ClaimFiled(
        uint256 indexed id, uint256 amount, bytes32 docHash, string link, string note, uint64 endsAt, uint256 totalBacking
    );
    event ClaimOpposed(uint256 indexed id, address indexed sarraf, uint256 weight);
    event ClaimWithdrawn(uint256 indexed id);
    event ClaimPaid(uint256 indexed id, address indexed to, uint256 amount);
    event CharityListProposed(address[] wallets, uint16[] shareBps, string[] names, uint64 effectiveAt);
    event CharityPaid(address indexed wallet, uint256 amount);
    event CharityOwed(address indexed wallet, uint256 amount);
    event GovernorReplaced(address indexed governor);
    event SwapProposed(address indexed swap, uint64 effectiveAt);

    modifier onlyMaintainer() {
        require(msg.sender == maintainer, "Costs: not maintainer");
        _;
    }

    /// While a swap or a transfer out is running, no other may start.
    modifier nonReentrant() {
        require(!_busy, "Costs: reentered");
        _busy = true;
        _;
        _busy = false;
    }

    constructor(
        ITreasuryToken usdt_,
        IMemberCount members_,
        ISarrafBacking sarrafs_,
        address maintainer_,
        IPriceRef priceRef_
    ) {
        require(
            address(usdt_) != address(0) && address(members_) != address(0) && address(sarrafs_) != address(0)
                && maintainer_ != address(0),
            "Costs: zero address"
        );
        usdt = usdt_;
        members = members_;
        sarrafs = sarrafs_;
        priceRef = priceRef_;
        maintainer = maintainer_;
        governor = maintainer_;
        deployer = msg.sender;
    }

    /// One-time wiring by the deployer (pool and paymaster come later).
    function init(address reservePool_, IGasTanks tanks_, address swap_) external {
        require(msg.sender == deployer && reservePool == address(0), "Costs: not allowed");
        require(reservePool_ != address(0) && address(tanks_) != address(0), "Costs: zero address");
        reservePool = reservePool_;
        tanks = tanks_;
        currentSwap = swap_;
    }

    // ------------------------------------------------------------- the charge

    /// The pool has just sent `amount` here from `sarraf`'s deposit.
    function charged(address sarraf, uint256 amount) external {
        require(msg.sender == reservePool, "Costs: only pool");
        totalCharged += amount;
        uint256 target = REFILL_TARGET + RESERVE_PER_MEMBER * members.memberCount(sarraf);
        if (target > MAX_TARGET) target = MAX_TARGET;
        uint256 have = gasCredit[sarraf];
        // No swap or no price: nothing is set aside. A deposit never fails for
        // either (hence the raw call: try/catch would let a bad reply revert).
        if (swap().code.length == 0 || address(priceRef).code.length == 0) {
            target = 0;
        } else {
            uint256 locked = tanks.lockedOf(sarraf);
            if (locked != 0) {
                (bool ok, bytes memory ret) =
                    address(priceRef).staticcall(abi.encodeCall(IPriceRef.celoToUsdt, (locked)));
                if (ok && ret.length == 32) {
                    uint256 value = abi.decode(ret, (uint256));
                    have += value < MAX_TARGET ? value : MAX_TARGET;
                } else {
                    target = 0;
                }
            }
        }
        uint256 toGas = target > have ? target - have : 0;
        if (toGas > amount) toGas = amount;
        if (toGas != 0) {
            gasCredit[sarraf] += toGas;
            totalGasCredit += toGas;
        }
        emit Charged(sarraf, amount, toGas);
    }

    /// Buy `sarraf`'s set-aside USDT as locked CELO in its tank. Anyone.
    function refill(address sarraf) external nonReentrant {
        uint256 amount = gasCredit[sarraf];
        require(amount >= MIN_REFILL, "Costs: nothing to refill");
        address s = swap();
        require(s != address(0) && address(priceRef) != address(0), "Costs: no swap");
        gasCredit[sarraf] = 0;
        totalGasCredit -= amount;
        uint256 minOut = priceRef.minCelo(amount);
        uint256 before = address(this).balance;
        require(usdt.approve(s, amount), "Costs: approve failed");
        ITreasurySwap(s).swap(amount, minOut, address(this));
        require(usdt.approve(s, 0), "Costs: approve failed");
        uint256 got = address(this).balance - before;
        require(got >= minOut && got > 0, "Costs: swap below minimum");
        tanks.depositLocked{value: got}(sarraf);
        emit Refilled(sarraf, amount, got);
    }

    /// CELO arrives only from the swap, inside {refill}.
    receive() external payable {
        require(msg.sender == swap(), "Costs: not the swap");
    }

    /// The swap in force.
    function swap() public view returns (address) {
        return pendingSwapAt != 0 && block.timestamp >= pendingSwapAt ? pendingSwap : currentSwap;
    }

    function proposeSwap(address swap_) external onlyMaintainer {
        currentSwap = swap();
        pendingSwap = swap_;
        pendingSwapAt = uint64(block.timestamp + NOTICE);
        emit SwapProposed(swap_, pendingSwapAt);
    }

    /// The pool has just sent the `amount` redeem fee here.
    function recordFee(uint256 amount) external {
        require(msg.sender == reservePool, "Costs: only pool");
        totalRedeemFees += amount;
        emit RedeemFeeReceived(amount);
    }

    // ------------------------------------------------------- giving and costs

    /// Adds to the treasury. It is a gift: nothing is ever paid back.
    function donate(uint256 amount, string calldata note) external {
        require(amount > 0, "Costs: zero amount");
        totalDonated += amount;
        require(usdt.transferFrom(msg.sender, address(this), amount), "Costs: pull failed");
        emit Donated(msg.sender, amount, note);
    }

    /// A public statement of work or costs given without payment. Moves nothing.
    function recordSacrifice(uint256 amount, string calldata note) external onlyMaintainer {
        totalSacrificed += amount;
        emit SacrificeRecorded(amount, note);
    }

    /// USDT free for costs and charity: everything but gas credit and owed shares.
    function funds() public view returns (uint256) {
        return usdt.balanceOf(address(this)) - totalGasCredit - totalOwed;
    }

    // ----------------------------------------------------------- cost claims

    /// Let sarrafs vote claims down, from the next filing on. One way.
    function enableVoting() external onlyMaintainer {
        require(!votingEnabled, "Costs: voting already on");
        votingEnabled = true;
        emit VotingEnabled();
    }

    /// Ask to be paid for running costs. `docHash` fixes the document behind
    /// `link`, so it cannot be swapped during the vote.
    function fileClaim(uint256 amount, bytes32 docHash, string calldata link, string calldata note)
        external
        onlyMaintainer
        returns (uint256 id)
    {
        require(amount > 0 && amount <= type(uint128).max, "Costs: bad amount");
        require(docHash != bytes32(0) && bytes(link).length != 0, "Costs: no document");
        require(bytes(link).length <= MAX_TEXT && bytes(note).length <= MAX_TEXT, "Costs: text too long");
        id = _claims.length;
        require(
            id < MAX_OPEN_CLAIMS || block.timestamp >= _claims[id - MAX_OPEN_CLAIMS].filedAt + VOTING_PERIOD,
            "Costs: too many open claims"
        );
        Claim storage c = _claims.push();
        c.filedAt = uint64(block.timestamp);
        c.votable = votingEnabled;
        c.amount = amount;
        c.totalBacking = sarrafs.totalTwab();
        if (block.timestamp > LONG_STANDING) {
            c.standing = uint32(sarrafs.standingCount(block.timestamp - LONG_STANDING));
        }
        c.docHash = docHash;
        c.link = link;
        c.note = note;
        emit ClaimFiled(id, amount, docHash, link, note, uint64(block.timestamp + VOTING_PERIOD), c.totalBacking);
    }

    /// Vote NO, once per sarraf per claim (there is no yes: silence passes). The
    /// weight is the backing averaged up to the moment the claim was FILED, the
    /// same instant for everyone, so moving hawala between sarrafs afterwards
    /// cannot count it twice.
    function voteNo(uint256 id) external {
        Claim storage c = _claims[id];
        require(c.votable, "Costs: no vote on this claim");
        require(!c.withdrawn && block.timestamp < c.filedAt + VOTING_PERIOD, "Costs: voting closed");
        require(sarrafs.firstCertifiedAt(msg.sender) != 0, "Costs: not a certified sarraf");
        require(!hasVoted[id][msg.sender], "Costs: already voted");
        uint256 weight = sarrafs.twabAt(msg.sender, c.filedAt);
        bool counted = c.filedAt > LONG_STANDING
            && sarrafs.wasStanding(msg.sender, c.filedAt, c.filedAt - LONG_STANDING);
        require(weight != 0 || counted, "Costs: no backing when filed");
        if (counted) c.noStanding += 1;
        hasVoted[id][msg.sender] = true;
        c.no += weight;
        emit ClaimOpposed(id, msg.sender, weight);
    }

    /// Give up what has not been paid of a claim (in the vote or after it).
    function withdrawClaim(uint256 id) external onlyMaintainer {
        Claim storage c = _claims[id];
        require(!c.withdrawn && c.paid < c.amount, "Costs: nothing to withdraw");
        c.withdrawn = true;
        emit ClaimWithdrawn(id);
    }

    /// Pay approved claims, oldest first, as far as the funds go. Anyone.
    function payClaims() external nonReentrant {
        uint256 i = firstOpenClaim;
        uint256 n = _claims.length;
        uint256 free = funds();
        while (i < n) {
            Claim storage c = _claims[i];
            if (!c.withdrawn) {
                if (block.timestamp < c.filedAt + VOTING_PERIOD) break;
                if (!_rejected(c)) {
                    uint256 due = c.amount - c.paid;
                    uint256 part = due < free ? due : free;
                    if (part != 0) {
                        c.paid += part;
                        free -= part;
                        totalPaidForCosts += part;
                        require(usdt.transfer(maintainer, part), "Costs: transfer failed");
                        emit ClaimPaid(i, maintainer, part);
                    }
                    if (part != due) break;
                }
            }
            ++i;
        }
        firstOpenClaim = i;
    }

    function claimCount() external view returns (uint256) {
        return _claims.length;
    }

    function claimAt(uint256 id) external view returns (Claim memory) {
        return _claims[id];
    }

    /// Whether the votes so far would reject `id` (final once voting ends).
    function isRejected(uint256 id) external view returns (bool) {
        return _rejected(_claims[id]);
    }

    function _rejected(Claim storage c) internal view returns (bool) {
        if (c.no * REJECT_DIVISOR > c.totalBacking) return true;
        return c.standing >= MIN_STANDING && uint256(c.noStanding) * 2 > c.standing;
    }

    /// Approved and not yet paid: what the maintainer is owed.
    function claimsDue() public view returns (uint256 sum) {
        for (uint256 i = firstOpenClaim; i < _claims.length; ++i) {
            Claim storage c = _claims[i];
            if (c.withdrawn || block.timestamp < c.filedAt + VOTING_PERIOD || _rejected(c)) continue;
            sum += c.amount - c.paid;
        }
    }

    /// Claims approved in the last 365 days (of a withdrawn one, what was paid).
    function approvedLastYear() public view returns (uint256 sum) {
        for (uint256 i = _claims.length; i != 0; --i) {
            Claim storage c = _claims[i - 1];
            uint256 endsAt = c.filedAt + VOTING_PERIOD;
            if (block.timestamp < endsAt) continue;
            if (block.timestamp >= endsAt + 365 days) break;
            if (c.withdrawn) sum += c.paid;
            else if (!_rejected(c)) sum += c.amount;
        }
    }

    /// Kept before anything is given away, on top of {claimsDue}.
    function reserve() public view returns (uint256) {
        uint256 year = approvedLastYear();
        return year > MIN_RESERVE ? year : MIN_RESERVE;
    }

    // ---------------------------------------------------------------- charity

    function proposeCharities(address[] calldata wallets, uint16[] calldata shareBps, string[] calldata names)
        external
    {
        require(msg.sender == governor, "Costs: not governor");
        require(
            wallets.length == shareBps.length && wallets.length == names.length && wallets.length <= MAX_CHARITIES,
            "Costs: bad list"
        );
        _applyList();
        delete _pendingList;
        uint256 total;
        for (uint256 i; i < wallets.length; ++i) {
            require(wallets[i] != address(0) && wallets[i] != address(this) && shareBps[i] != 0, "Costs: bad list");
            total += shareBps[i];
            _pendingList.push(Charity(wallets[i], shareBps[i], names[i]));
        }
        require(wallets.length == 0 || total == BPS, "Costs: shares must add to 100%");
        pendingListAt = uint64(block.timestamp + NOTICE);
        emit CharityListProposed(wallets, shareBps, names, pendingListAt);
    }

    function replaceGovernor(address next) external {
        require(msg.sender == governor && !governorReplaced, "Costs: cannot replace");
        require(next != address(0), "Costs: zero address");
        governorReplaced = true;
        governor = next;
        emit GovernorReplaced(next);
    }

    /// The list in force.
    function charities() public view returns (Charity[] memory) {
        return pendingListAt != 0 && block.timestamp >= pendingListAt ? _pendingList : _list;
    }

    /// An announced list that does not apply yet (empty if none).
    function pendingCharities() external view returns (Charity[] memory) {
        return pendingListAt != 0 && block.timestamp < pendingListAt ? _pendingList : new Charity[](0);
    }

    function _applyList() internal {
        if (pendingListAt == 0 || block.timestamp < pendingListAt) return;
        delete _list;
        for (uint256 i; i < _pendingList.length; ++i) {
            _list.push(_pendingList[i]);
        }
        delete _pendingList;
        pendingListAt = 0;
    }

    /// Give away everything above {reserve} and {claimsDue}. Anyone. With no
    /// list it stays.
    function distribute() external nonReentrant {
        _applyList();
        uint256 n = _list.length;
        uint256 free = funds();
        uint256 keep = reserve() + claimsDue();
        require(n != 0 && free > keep, "Costs: nothing to give");
        uint256 excess = free - keep;
        for (uint256 i; i < n; ++i) {
            uint256 part = excess * _list[i].shareBps / BPS;
            if (part == 0) continue;
            totalToCharity += part;
            _pay(_list[i].wallet, part);
        }
    }

    function claim(address wallet) external nonReentrant {
        uint256 amount = owed[wallet];
        require(amount != 0, "Costs: nothing owed");
        owed[wallet] = 0;
        totalOwed -= amount;
        require(usdt.transfer(wallet, amount), "Costs: transfer failed");
        emit CharityPaid(wallet, amount);
    }

    /// A refused transfer (a blocked address) is kept, not lost or blocking.
    function _pay(address wallet, uint256 amount) internal {
        (bool ok, bytes memory ret) = address(usdt).call(abi.encodeCall(ITreasuryToken.transfer, (wallet, amount)));
        if (ok && (ret.length == 0 || abi.decode(ret, (bool)))) {
            emit CharityPaid(wallet, amount);
        } else {
            owed[wallet] += amount;
            totalOwed += amount;
            emit CharityOwed(wallet, amount);
        }
    }
}
