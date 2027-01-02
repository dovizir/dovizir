// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IShopIou {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
    function totalBalanceOf(address account) external view returns (uint256);
    function canHold(address account, uint256 total) external view returns (bool);
}

interface IShopMembers {
    function sarrafOf(address member) external view returns (address);
    function kycLevelOf(address member) external view returns (uint8);
}

interface IShopSarrafs {
    function isCertified(address sarraf) external view returns (bool);
    function isSuspended(address sarraf) external view returns (bool);
}

/// @title ShopEscrow — buyer protection for online shopping
/// @notice The buyer's hawala is held until the goods arrive. No fee.
///
///  - A sarraf registers its own member as a shop; the shop states how many
///    days (1 to {MAX_SHIP_DAYS}) it needs to ship.
///  - The buyer pays by SENDING hawala here with the order in `data` (one call,
///    no approval). Nothing else is ever accepted.
///  - The shop accepts within {ACCEPT_WINDOW}, ships within its stated days and
///    records delivery; {RELEASE_WINDOW} later the money is the shop's unless
///    the buyer reported a problem. The buyer may confirm earlier.
///  - A problem: the shop answers, the buyer may accept or dispute, the shop's
///    sarraf decides, either side may appeal to the maintainer.
///
/// EVERY state has a timeout anyone can trigger ({settle}), so money is never
/// stranded by somebody's silence. A payout the recipient cannot take (the
/// 1,000 hawala rule without recovery words, a pause) is booked in {owed} and
/// claimed later; it never reverts the step and never goes to the other side.
///
/// Only hashes of the order details, tracking reference and evidence are here.
/// This contract must be on the IouToken's holding-gate exempt list.
contract ShopEscrow {
    uint256 public constant ACCEPT_WINDOW = 24 hours;
    uint8 public constant MAX_SHIP_DAYS = 7;
    /// After delivery is recorded: the buyer's time to report a problem.
    uint256 public constant RELEASE_WINDOW = 7 days;
    /// Shipped and delivery never recorded: then the sarraf reviews it.
    uint256 public constant DELIVERY_DEADLINE = 30 days;
    /// The shop's time to answer a problem.
    uint256 public constant ANSWER_WINDOW = 3 days;
    /// The buyer's time to dispute the shop's answer, else the answer stands.
    uint256 public constant REPLY_WINDOW = 7 days;
    uint256 public constant SARRAF_WINDOW = 7 days;
    uint256 public constant APPEAL_WINDOW = 3 days;
    uint256 public constant MAINTAINER_WINDOW = 30 days;
    /// Gas for one payout, and what must be left over to book it if it fails.
    uint256 internal constant PAY_GAS = 150_000;
    uint256 internal constant PAY_RESERVE = 60_000;
    /// A sponsored report, dispute or appeal that the buyer's sarraf does not
    /// pay: tries per order and step, and per judging sarraf per day.
    uint256 public constant BUYER_STEP_TRIES = 2;
    uint256 public constant BUYER_STEPS_PER_DAY = 20;

    enum Status {
        None,
        Paid, //      waiting for the shop to accept
        Accepted, //  waiting for shipment
        Shipped, //   waiting for delivery
        Delivered, // the buyer's {RELEASE_WINDOW}
        Problem, //   waiting for the shop's answer
        Answered, //  the shop offered a part (or nothing); buyer's turn
        Disputed, //  the sarraf decides
        Decided, //   sarraf decided; appeal window
        Appealed, //  the maintainer decides
        Closed
    }

    struct Order {
        address buyer;
        address shop;
        address sarraf; // the shop's sarraf when paid: the judge
        Status status;
        uint64 since; // when `status` began
        uint8 shipDays;
        uint256 trancheId;
        uint256 amount;
        uint256 toBuyer; // the offered or decided refund
    }

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    struct Shop {
        address sarraf; // who registered it
        uint8 shipDays;
        bool enabled;
    }

    /// The KYC level of a member whose address and business its sarraf checked.
    uint8 internal constant SHOP_LEVEL = 2;

    IShopIou public immutable iou;
    IShopMembers public immutable members;
    IShopSarrafs public immutable sarrafs;
    address public immutable maintainer;

    mapping(address => Shop) public shops;
    mapping(uint256 => Order) internal _orders;
    uint256 public orderCount;
    /// Accepted, unsettled amounts per shop (for the recovery-words check).
    mapping(address => uint256) public pendingOf;
    /// account => tranche => hawala waiting to be claimed.
    mapping(address => mapping(uint256 => uint256)) public owed;

    bool private _busy;
    address private immutable _deployer;
    /// The only account that may spend the buyer-step budget.
    address public paymaster;
    mapping(bytes32 => uint256) public buyerStepTries;
    mapping(address => mapping(uint256 => uint256)) public buyerStepsOn;

    event ShopSet(address indexed shop, address indexed sarraf, bool enabled);
    event ShipDaysSet(address indexed shop, uint8 shipDays);
    event OrderPaid(
        uint256 indexed id,
        address indexed buyer,
        address indexed shop,
        address sarraf,
        uint256 trancheId,
        uint256 amount,
        uint8 shipDays,
        bytes32 detailsHash
    );
    /// Every change of status. `ref` is the tracking or evidence hash, if any.
    event OrderStatus(uint256 indexed id, Status status, address indexed by, uint256 toBuyer, bytes32 ref);
    event OrderClosed(uint256 indexed id, uint256 toBuyer, uint256 toShop);
    event Owed(address indexed account, uint256 indexed trancheId, uint256 amount);
    event Claimed(address indexed account, uint256 indexed trancheId, uint256 amount);

    modifier nonReentrant() {
        require(!_busy, "Shop: reentrancy");
        _busy = true;
        _;
        _busy = false;
    }

    constructor(IShopIou iou_, IShopMembers members_, IShopSarrafs sarrafs_, address maintainer_) {
        require(
            address(iou_) != address(0) && address(members_) != address(0) && address(sarrafs_) != address(0)
                && maintainer_ != address(0),
            "Shop: zero address"
        );
        iou = iou_;
        members = members_;
        sarrafs = sarrafs_;
        maintainer = maintainer_;
        _deployer = msg.sender;
    }

    /// One-time wiring by the deployer.
    function initPaymaster(address paymaster_) external {
        require(msg.sender == _deployer && paymaster == address(0), "Shop: not allowed");
        paymaster = paymaster_;
    }

    // --------------------------------------------------------------- registry

    /// @notice A certified sarraf registers (or removes) its member as a shop.
    /// Removing never touches orders already paid.
    function setShop(address shop, bool enabled) external {
        if (enabled) {
            require(sarrafs.isCertified(msg.sender) && !_suspended(msg.sender), "Shop: sarraf not certified");
            require(members.sarrafOf(shop) == msg.sender, "Shop: not your member");
            require(members.kycLevelOf(shop) == SHOP_LEVEL, "Shop: business not checked");
        } else {
            require(
                msg.sender == shop || msg.sender == shops[shop].sarraf || msg.sender == members.sarrafOf(shop),
                "Shop: not allowed"
            );
        }
        Shop storage s = shops[shop];
        if (enabled) s.sarraf = msg.sender;
        if (s.shipDays == 0) s.shipDays = MAX_SHIP_DAYS;
        s.enabled = enabled;
        emit ShopSet(shop, s.sarraf, enabled);
    }

    function setShipDays(uint8 days_) external {
        require(days_ >= 1 && days_ <= MAX_SHIP_DAYS, "Shop: ship days");
        shops[msg.sender].shipDays = days_;
        emit ShipDaysSet(msg.sender, days_);
    }

    /// @notice Whether a payment to `shop` would be accepted now.
    function isOpen(address shop) public view returns (bool) {
        Shop storage s = shops[shop];
        return s.enabled && members.sarrafOf(shop) == s.sarraf && members.kycLevelOf(shop) == SHOP_LEVEL
            && sarrafs.isCertified(s.sarraf)
            && !_suspended(s.sarraf);
    }

    // ------------------------------------------------------------------- pay

    /// @dev The only way in: `data` = abi.encode(shop, detailsHash, shipDays).
    /// `shipDays` is what the buyer was shown; a changed value reverts.
    function onERC1155Received(address, address from, uint256 id, uint256 amount, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        require(msg.sender == address(iou), "Shop: not hawala");
        require(from != address(0) && amount > 0 && data.length == 96, "Shop: not an order");
        (address shop, bytes32 detailsHash, uint8 shipDays) = abi.decode(data, (address, bytes32, uint8));
        require(shop != from, "Shop: own shop");
        require(isOpen(shop), "Shop: not a shop");
        Shop storage s = shops[shop];
        require(shipDays == s.shipDays, "Shop: ship days changed");
        uint256 oid = ++orderCount;
        _orders[oid] = Order(from, shop, s.sarraf, Status.Paid, uint64(block.timestamp), shipDays, id, amount, 0);
        emit OrderPaid(oid, from, shop, s.sarraf, id, amount, shipDays, detailsHash);
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert("Shop: one tranche per order");
    }

    // ----------------------------------------------------------------- orders

    function orderOf(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    /// Full refund before the shop accepts.
    function cancel(uint256 id) external nonReentrant {
        Order storage o = _at(id, Status.Paid);
        require(msg.sender == o.buyer, "Shop: not the buyer");
        _close(id, o, o.amount);
    }

    function accept(uint256 id) external {
        Order storage o = _at(id, Status.Paid);
        require(msg.sender == o.shop, "Shop: not the shop");
        require(block.timestamp < o.since + ACCEPT_WINDOW, "Shop: too late");
        uint256 pending = pendingOf[o.shop] + o.amount;
        require(iou.canHold(o.shop, iou.totalBalanceOf(o.shop) + pending), "Shop: save recovery words first");
        pendingOf[o.shop] = pending;
        _move(id, o, Status.Accepted, 0, 0);
    }

    function ship(uint256 id, bytes32 trackingHash) external {
        Order storage o = _at(id, Status.Accepted);
        require(msg.sender == o.shop, "Shop: not the shop");
        require(block.timestamp < o.since + uint256(o.shipDays) * 1 days, "Shop: too late");
        _move(id, o, Status.Shipped, 0, trackingHash);
    }

    function delivered(uint256 id) external {
        Order storage o = _at(id, Status.Shipped);
        require(msg.sender == o.shop, "Shop: not the shop");
        require(block.timestamp < o.since + DELIVERY_DEADLINE, "Shop: too late");
        _move(id, o, Status.Delivered, 0, 0);
    }

    /// The buyer is satisfied: the shop is paid now. Allowed until the order
    /// is closed, so it also withdraws the buyer's own complaint.
    function confirm(uint256 id) external nonReentrant {
        Order storage o = _orders[id];
        require(msg.sender == o.buyer, "Shop: not the buyer");
        Status st = o.status;
        require(st >= Status.Accepted && st < Status.Closed, "Shop: wrong status");
        _close(id, o, 0);
    }

    /// "Something is wrong" or "not received".
    function reportProblem(uint256 id, bytes32 evidenceHash) external {
        Order storage o = _orders[id];
        require(msg.sender == o.buyer, "Shop: not the buyer");
        require(
            o.status == Status.Shipped
                || (o.status == Status.Delivered && block.timestamp < o.since + RELEASE_WINDOW),
            "Shop: cannot report now"
        );
        _move(id, o, Status.Problem, 0, evidenceHash);
    }

    /// The shop gives everything back, at any point before the order is closed.
    function refund(uint256 id) external nonReentrant {
        Order storage o = _orders[id];
        require(msg.sender == o.shop, "Shop: not the shop");
        require(o.status != Status.None && o.status != Status.Closed, "Shop: wrong status");
        _close(id, o, o.amount);
    }

    /// The shop's answer to a problem: give back `toBuyer` (0 = it rejects).
    /// A full refund is {refund}.
    function answer(uint256 id, uint256 toBuyer, bytes32 evidenceHash) external {
        Order storage o = _at(id, Status.Problem);
        require(msg.sender == o.shop, "Shop: not the shop");
        require(block.timestamp < o.since + ANSWER_WINDOW, "Shop: too late");
        require(toBuyer < o.amount, "Shop: use refund");
        _move(id, o, Status.Answered, toBuyer, evidenceHash);
    }

    /// The buyer takes the shop's offer.
    function acceptAnswer(uint256 id) external nonReentrant {
        Order storage o = _at(id, Status.Answered);
        require(msg.sender == o.buyer, "Shop: not the buyer");
        _close(id, o, o.toBuyer);
    }

    /// Ask the sarraf: the buyer after an answer, or after the shop's silence.
    function dispute(uint256 id, bytes32 evidenceHash) external {
        Order storage o = _orders[id];
        require(msg.sender == o.buyer, "Shop: not the buyer");
        require(
            (o.status == Status.Answered && block.timestamp < o.since + REPLY_WINDOW)
                || (o.status == Status.Problem && block.timestamp >= o.since + ANSWER_WINDOW),
            "Shop: cannot dispute now"
        );
        _move(id, o, Status.Disputed, o.toBuyer, evidenceHash);
    }

    /// Buyer or shop adds evidence while the order is being argued.
    function addEvidence(uint256 id, bytes32 evidenceHash) external {
        Order storage o = _orders[id];
        require(msg.sender == o.buyer || msg.sender == o.shop, "Shop: not a party");
        require(o.status >= Status.Problem && o.status < Status.Closed, "Shop: wrong status");
        emit OrderStatus(id, o.status, msg.sender, o.toBuyer, evidenceHash);
    }

    /// The sarraf or the maintainer rules. The shop's sarraf first (unless it
    /// is decertified, suspended or itself a party); the maintainer on appeal, when the
    /// sarraf cannot judge, or when it has not within {SARRAF_WINDOW}.
    function decide(uint256 id, uint256 toBuyer, bytes32 reasonHash) external nonReentrant {
        Order storage o = _orders[id];
        require(toBuyer <= o.amount, "Shop: more than paid");
        if (o.status == Status.Appealed) {
            require(msg.sender == maintainer, "Shop: not the maintainer");
            emit OrderStatus(id, Status.Appealed, msg.sender, toBuyer, reasonHash);
            _close(id, o, toBuyer);
            return;
        }
        require(o.status == Status.Disputed, "Shop: wrong status");
        bool canJudge = _canJudge(o);
        if (msg.sender == o.sarraf && canJudge && block.timestamp < o.since + SARRAF_WINDOW) {
            _move(id, o, Status.Decided, toBuyer, reasonHash);
            return;
        }
        require(
            msg.sender == maintainer && (!canJudge || block.timestamp >= o.since + SARRAF_WINDOW),
            "Shop: not the judge"
        );
        emit OrderStatus(id, Status.Disputed, msg.sender, toBuyer, reasonHash);
        _close(id, o, toBuyer);
    }

    function appeal(uint256 id, bytes32 evidenceHash) external {
        Order storage o = _at(id, Status.Decided);
        require(msg.sender == o.buyer || msg.sender == o.shop, "Shop: not a party");
        require(block.timestamp < o.since + APPEAL_WINDOW, "Shop: too late");
        _move(id, o, Status.Appealed, o.toBuyer, evidenceHash);
    }

    // --------------------------------------------------------------- timeouts

    /// @notice When {settle} may next act on `id` (0 = never: not open).
    function dueAt(uint256 id) public view returns (uint256) {
        Order storage o = _orders[id];
        Status st = o.status;
        uint256 window;
        if (st == Status.Paid) window = ACCEPT_WINDOW;
        else if (st == Status.Accepted) window = uint256(o.shipDays) * 1 days;
        else if (st == Status.Shipped) window = DELIVERY_DEADLINE;
        else if (st == Status.Delivered) window = RELEASE_WINDOW;
        else if (st == Status.Problem) window = ANSWER_WINDOW + REPLY_WINDOW;
        else if (st == Status.Answered) window = REPLY_WINDOW;
        else if (st == Status.Disputed) window = SARRAF_WINDOW + MAINTAINER_WINDOW;
        else if (st == Status.Decided) window = APPEAL_WINDOW;
        else if (st == Status.Appealed) window = MAINTAINER_WINDOW;
        else return 0;
        return o.since + window;
    }

    /// @notice Apply what silence means. Anyone, once {dueAt} has passed.
    ///   not accepted / not shipped           -> buyer refunded
    ///   shipped, delivery never recorded     -> to the sarraf
    ///   delivered, nothing reported          -> shop paid
    ///   problem, neither side went further   -> to the sarraf
    ///   answered, buyer silent               -> the answer stands
    ///   disputed, no one ever ruled          -> buyer refunded
    ///   decided, no appeal / appeal unheard  -> the sarraf's ruling stands
    function settle(uint256 id) external nonReentrant {
        uint256 due = dueAt(id);
        require(due != 0 && block.timestamp >= due, "Shop: not due");
        Order storage o = _orders[id];
        Status st = o.status;
        if (st == Status.Shipped || st == Status.Problem) _move(id, o, Status.Disputed, 0, 0);
        else if (st == Status.Delivered) _close(id, o, 0);
        else if (st == Status.Paid || st == Status.Accepted || st == Status.Disputed) _close(id, o, o.amount);
        else _close(id, o, o.toBuyer);
    }

    // ------------------------------------------------------------ sponsorship

    /// @notice For the paymaster: `who`'s account call `callData`, when it is
    /// exactly ONE step {buyerStep} allows, spends a try and names the judge
    /// (who pays). Zero when it is anything else.
    function takeBuyerStep(address who, bytes calldata callData) external returns (address judge) {
        require(msg.sender == paymaster, "Shop: not the paymaster");
        (bytes4 step, uint256 id) = _singleCall(callData);
        judge = buyerStep(id, who, step);
        if (judge == address(0)) return judge;
        bytes32 key = keccak256(abi.encode(id, step));
        uint256 day = block.timestamp / 1 days;
        require(
            buyerStepTries[key] < BUYER_STEP_TRIES && buyerStepsOn[judge][day] < BUYER_STEPS_PER_DAY,
            "Shop: buyer step budget"
        );
        buyerStepTries[key] += 1;
        buyerStepsOn[judge][day] += 1;
    }

    /// The step and order when an account's `execute` or one-call `executeBatch`
    /// is a two-word call to this contract with no value; else zero.
    function _singleCall(bytes calldata callData) internal view returns (bytes4, uint256) {
        if (callData.length < 4) return (bytes4(0), 0);
        address target;
        uint256 value;
        bytes memory data;
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == 0xb61d27f6) {
            (target, value, data) = abi.decode(callData[4:], (address, uint256, bytes));
        } else if (sel == 0x34fcd5be) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            if (calls.length != 1) return (bytes4(0), 0);
            (target, value, data) = (calls[0].target, calls[0].value, calls[0].data);
        }
        if (target != address(this) || value != 0 || data.length != 68) return (bytes4(0), 0);
        uint256 id;
        assembly {
            id := mload(add(data, 36))
        }
        return (bytes4(data), id);
    }

    /// @notice The judge of order `id` when `who`, its buyer, may take the
    /// deadline-bound step `selector` right now; zero otherwise.
    function buyerStep(uint256 id, address who, bytes4 selector) public view returns (address) {
        Order storage o = _orders[id];
        if (who != o.buyer) return address(0);
        Status st = o.status;
        uint256 age = block.timestamp - o.since;
        bool ok;
        if (selector == this.reportProblem.selector) {
            ok = st == Status.Shipped || (st == Status.Delivered && age < RELEASE_WINDOW);
        } else if (selector == this.dispute.selector) {
            ok = (st == Status.Answered && age < REPLY_WINDOW) || (st == Status.Problem && age >= ANSWER_WINDOW);
        } else if (selector == this.appeal.selector) {
            ok = st == Status.Decided && age < APPEAL_WINDOW;
        }
        return ok ? o.sarraf : address(0);
    }

    // ----------------------------------------------------------------- claims

    /// @notice Take hawala that could not be delivered when an order closed, in
    /// parts if a limit allows only that much at a time.
    function claim(uint256 trancheId, uint256 amount) external nonReentrant {
        require(amount > 0 && amount <= owed[msg.sender][trancheId], "Shop: nothing to claim");
        owed[msg.sender][trancheId] -= amount;
        iou.safeTransferFrom(address(this), msg.sender, trancheId, amount, "");
        emit Claimed(msg.sender, trancheId, amount);
    }

    // -------------------------------------------------------------- internals

    function _at(uint256 id, Status st) internal view returns (Order storage o) {
        o = _orders[id];
        require(o.status == st, "Shop: wrong status");
    }

    function _move(uint256 id, Order storage o, Status st, uint256 toBuyer, bytes32 ref) internal {
        o.status = st;
        o.since = uint64(block.timestamp);
        o.toBuyer = toBuyer;
        emit OrderStatus(id, st, msg.sender, toBuyer, ref);
    }

    function _close(uint256 id, Order storage o, uint256 toBuyer) internal {
        // Only an accepted order is counted in pendingOf.
        if (o.status != Status.Paid) pendingOf[o.shop] -= o.amount;
        o.status = Status.Closed;
        o.since = uint64(block.timestamp);
        o.toBuyer = toBuyer;
        uint256 toShop = o.amount - toBuyer;
        emit OrderClosed(id, toBuyer, toShop);
        _pay(o.buyer, o.trancheId, toBuyer);
        _pay(o.shop, o.trancheId, toShop);
    }

    function _pay(address to, uint256 trancheId, uint256 amount) internal {
        if (amount == 0) return;
        // A capped allowance, so a recipient that burns gas cannot take what
        // booking the debt needs. NOTHING is demanded up front: a bundler sizes
        // a sponsored call by the gas it uses, and a demand beyond that would
        // fail every payout made from the app.
        uint256 gasBefore = gasleft();
        try iou.safeTransferFrom{gas: PAY_GAS}(address(this), to, trancheId, amount, "") {}
        catch (bytes memory reason) {
            // A refusal says why (words needed, paused). Silence is what running
            // out of gas looks like: book it only if the full allowance was
            // given, so a caller cannot starve a payout into `owed`.
            require(reason.length != 0 || gasBefore >= PAY_GAS + PAY_RESERVE, "Shop: more gas");
            owed[to][trancheId] += amount;
            emit Owed(to, trancheId, amount);
        }
    }

    function _canJudge(Order storage o) internal view returns (bool) {
        return o.sarraf != o.buyer && o.sarraf != o.shop && sarrafs.isCertified(o.sarraf) && !_suspended(o.sarraf);
    }

    function _suspended(address sarraf) internal view returns (bool) {
        return sarrafs.isSuspended(sarraf);
    }
}
