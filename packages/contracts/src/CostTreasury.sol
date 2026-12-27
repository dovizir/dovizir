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

/// @title CostTreasury — deposit charges and donations, run at cost
/// @notice Holds USDT from the ReservePool's deposit charge and from donations.
///  - A charge first tops up the paying sarraf's own gas: up to {REFILL_TARGET}
///    plus {RESERVE_PER_MEMBER} per member is set aside as its {gasCredit} and
///    later bought as LOCKED CELO by {refill} (anyone; never during a deposit).
///    The CELO actually received is checked against the immutable {priceRef},
///    so a replaced swap cannot keep the money;
///  - the maintainer may take at most {monthlyCap} in any 30 days, for running
///    costs. The cap starts at 10,000 USDT and can only be lowered;
///  - what exceeds a year of the cap ({reserve}) goes to the published charity
///    list by its shares ({distribute}, anyone). A new list applies 30 days
///    after it is published. The list's governor can be replaced exactly once;
///  - donations and the maintainer's declared unpaid work are public events.
///    Nothing is ever paid back to a donor, and there are no debts or votes.
contract CostTreasury {
    uint256 public constant NOTICE = 30 days;
    uint256 public constant WINDOW = 30 days;
    uint256 public constant INITIAL_MONTHLY_CAP = 10_000e6;
    uint256 public constant RESERVE_MONTHS = 12;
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

    struct Withdrawal {
        uint64 at;
        uint192 amount;
    }

    ITreasuryToken public immutable usdt;
    IMemberCount public immutable members;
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

    uint256 public monthlyCap = INITIAL_MONTHLY_CAP;
    /// The last withdrawals; a ninth within {WINDOW} of the first is refused.
    Withdrawal[8] internal _recent;
    uint256 internal _next;
    bool internal _busy;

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
    uint256 public totalDonated;
    uint256 public totalWithdrawn;
    uint256 public totalToCharity;
    uint256 public totalSacrificed;

    event Charged(address indexed sarraf, uint256 amount, uint256 toGas);
    event Refilled(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount);
    event Donated(address indexed from, uint256 amount, string note);
    event SacrificeRecorded(uint256 amount, string note);
    event Withdrawn(address indexed to, uint256 amount, string reason);
    event MonthlyCapLowered(uint256 cap);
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

    constructor(ITreasuryToken usdt_, IMemberCount members_, address maintainer_, IPriceRef priceRef_) {
        require(
            address(usdt_) != address(0) && address(members_) != address(0) && maintainer_ != address(0),
            "Costs: zero address"
        );
        usdt = usdt_;
        members = members_;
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

    /// The year of costs kept before anything is given away.
    function reserve() public view returns (uint256) {
        return monthlyCap * RESERVE_MONTHS;
    }

    function withdrawnLast30Days() public view returns (uint256 sum) {
        for (uint256 i; i < _recent.length; ++i) {
            Withdrawal memory w = _recent[i];
            if (w.at != 0 && block.timestamp < w.at + WINDOW) sum += w.amount;
        }
    }

    function withdraw(address to, uint256 amount, string calldata reason) external onlyMaintainer nonReentrant {
        require(amount > 0 && amount <= funds(), "Costs: more than the funds");
        require(withdrawnLast30Days() + amount <= monthlyCap, "Costs: over the monthly cap");
        uint256 i = _next;
        require(_recent[i].at == 0 || block.timestamp >= _recent[i].at + WINDOW, "Costs: too many withdrawals");
        _recent[i] = Withdrawal(uint64(block.timestamp), uint192(amount));
        _next = (i + 1) % _recent.length;
        totalWithdrawn += amount;
        require(usdt.transfer(to, amount), "Costs: transfer failed");
        emit Withdrawn(to, amount, reason);
    }

    function lowerMonthlyCap(uint256 cap) external onlyMaintainer {
        require(cap < monthlyCap, "Costs: not a decrease");
        monthlyCap = cap;
        emit MonthlyCapLowered(cap);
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

    /// Give away everything above {reserve}. Anyone. With no list it stays.
    function distribute() external nonReentrant {
        _applyList();
        uint256 n = _list.length;
        uint256 free = funds();
        uint256 keep = reserve();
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
