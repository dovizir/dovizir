// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ITomanIou {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
    /// The {ProtocolGuard} whose pause stops this token (zero: none wired).
    function guard() external view returns (address);
}

interface ITomanPause {
    function pausedUntil() external view returns (uint64);
    function pausedSeconds() external view returns (uint256);
}

interface ITomanMembers {
    function sarrafOf(address member) external view returns (address);
    /// The sarraf of the current membership, else of the last one.
    function lastSarrafOf(address account) external view returns (address);
    /// Whether `sarraf` has `account` as a member, or ever removed it.
    function boundTo(address account, address sarraf) external view returns (bool);
}

interface ITomanSarrafs {
    function isCertified(address sarraf) external view returns (bool);
    function isSuspended(address sarraf) external view returns (bool);
    function isLive(address sarraf) external view returns (bool);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title TomanEscrow — hawala held while toman is on its way
/// @notice One contract for the four toman flows. A DEAL has an owner of the
/// hawala, a tranche and one or more PARTS; each part has an amount, a payer
/// (who sends the toman), a confirmer (who receives the toman and says so) and
/// a payee (who gets the hawala when the toman is confirmed).
///
///   flow                     hawala from          confirms toman   hawala to
///   1 sale at a rep          customer             customer         sarraf / the rep (own toman)
///   2 purchase at a rep      the rep's float      the rep          customer
///   3 large sale             customer             customer         sarraf
///   4 large purchase         sarraf               rep or sarraf    customer
///
/// Funding is by SENDING hawala here with the deal in `data` (one call, no
/// approval), as in {ShopEscrow}. Flow 2 draws on a FLOAT: hawala the sarraf
/// set aside for one representative, which the sarraf may take back whenever
/// it is not in a deal. Representatives (payers of a sale, confirmers of a
/// purchase, float holders) must be the sarraf itself or its members.
///
/// A part is Waiting → Sent → Confirmed, or Disputed (by either side, or by the
/// hawala's owner) → divided by a second sarraf; after two silent judges it is
/// Undecided and moves only when both sides sign the same split. Either side
/// may give way alone at any time before the part closes: the payer returns the
/// hawala to its owner, the confirmer confirms. Nobody takes hawala back while
/// a part is Sent.
///
/// SILENCE IS RECEIPT: a part marked sent with BOTH a receipt and a tracking
/// code, whose confirmer says nothing for {CONFIRM_WINDOW}, counts as
/// confirmed ({settle}, anyone). "Not received" ({dispute}) stops that until
/// the hawala is paid out: also after the time has passed, and also after
/// {settle} while the part waits here for the deal's other parts. What the
/// confirmer said itself ({confirm}) is final. When a customer buys, the
/// sarraf whose hawala it is may say "not received" too. The clock starts
/// once, when the part is marked sent, and stands still while the protocol is
/// paused. Without both hashes, or in a deal opened as cash, silence opens a
/// dispute instead. The contract sees only hashes: it CANNOT tell whether a
/// receipt is real, so a confirmer who never looks can lose the hawala to a
/// false one.
///
/// Confirmed parts are paid out together once no part of the deal is still
/// Waiting or Sent; a disputed part does not hold the others back ({payOut}).
///
/// The maintainer has NO power over a deal. The protocol pause only delays:
/// it stops the silence clock and payouts. A payout the recipient cannot take
/// (paused, recovery words needed) is booked in {owed} and
/// claimed later; it never reverts the step and never goes to the other side.
///
/// Stored: amounts, times, parties and hashes of evidence. Never names, card
/// numbers or toman balances. An evidence hash (receipt image, tracking code)
/// is accepted once in this whole contract ({usedEvidence}).
///
/// Storage is kept small so a 20-part deal can be funded by a sponsored call:
/// a part stores one account (`who`: the representative's side) and the rest
/// comes from the deal.
///
/// This contract must be on the IouToken's holding-gate exempt list, on the
/// paymaster's target list and be the ReservePool's `handOutEscrow`.
contract TomanEscrow {
    // ------------------------------------------------------- fixed by design

    /// A shop sale's time to mark the toman sent; also a float reservation.
    uint256 public constant PAY_WINDOW = 15 minutes;
    /// The longest finish time a deal may carry (5 working days, as calendar days).
    uint256 public constant MAX_FINISH = 7 days;
    /// After Sent: the confirmer's time to answer, not counting pauses; then
    /// silence counts as receipt (see {settle}).
    uint256 public constant CONFIRM_WINDOW = 3 days;
    /// After a dispute opens: both sides add evidence and may refuse a judge.
    uint256 public constant EVIDENCE_WINDOW = 24 hours;
    /// Each judge's time to decide (at most two judges).
    uint256 public constant JUDGE_WINDOW = 3 days;
    uint256 public constant MAX_PARTS = 12;
    /// Sarrafs who agreed to judge, at most (bounds the draw's gas).
    uint256 public constant MAX_JUDGE_POOL = 24;
    /// Gas for one payout, and what must be left over to book it if it fails.
    uint256 internal constant PAY_GAS = 150_000;
    uint256 internal constant PAY_RESERVE = 60_000;
    /// EIP-2935 block-hash history (on Celo): a committed block's hash stays
    /// readable for 8191 blocks, not 256, so a party that lets it lapse to
    /// reroll the judges must wait that long each time.
    address internal constant HASH_HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    uint256 internal constant HISTORY_BLOCKS = 8191;

    uint8 internal constant KIND_SALE = 1; // flows 1, 3: the customer funds
    uint8 internal constant KIND_PURCHASE = 2; // flow 4: the sarraf funds
    uint8 internal constant KIND_FLOAT = 3; // flow 2: the sarraf sets hawala aside

    bytes32 public constant SPLIT_TYPEHASH = keccak256("Split(uint256 dealId,uint256 partId,uint256 toPayee)");
    bytes32 public constant NOT_RECEIVED_TYPEHASH = keccak256("NotReceived(uint256 dealId,uint256 partId,uint8 reason)");

    enum State {
        Waiting, //   toman not yet marked sent
        Sent, //      marked sent; the confirmer's turn
        Confirmed, // waiting for the deal's other parts, then paid
        Disputed, //  evidence, then a second sarraf divides it
        Undecided, // two judges failed: only both sides' signatures move it
        Closed
    }

    /// A deal as {dealOf} shows it.
    struct Deal {
        address owner; //    whose hawala: gets back what is not paid
        address sarraf; //   the deal's sarraf (its representatives pay or receive)
        address customer;
        address floatRep; // flow 2: returns go back to this rep's float
        address custSarraf; // the customer's own sarraf when the deal opened, or its last one
        uint256 trancheId;
        uint64 payBy; //     Waiting parts may be returned from then on
        bool customerPays; // flows 2, 4
        bool fromFloat;
        bool cash; //        paid in cash: silence never releases it
        uint256 open; //     parts Waiting or Sent
        uint256 confirmed; // parts Confirmed and not yet paid
    }

    /// A part as {partOf} shows it.
    struct Part {
        uint256 amount;
        uint256 toPayee; // a divided part's share to the payee (a confirmed one pays all)
        address payer;
        address confirmer;
        address payee;
        State state;
        uint64 since; // when `state` began (0 while Waiting)
        uint64 disputedAt;
        uint8 reason;
        uint64 drawBlock; // judges to draw from this block's hash (0: none pending)
        address judge1;
        address judge2;
        address refusedByPayer;
        address refusedByConfirmer;
        bool silenceReleases; // while Sent: what {settle} does at {dueAt}; while Confirmed: nobody said so
    }

    struct D {
        address sarraf;
        address customer;
        uint64 payBy;
        bool customerPays;
        bool fromFloat;
        uint8 open;
        uint8 confirmed;
        address floatRep;
        uint8 count; // parts
        bool cash;
        address custSarraf;
        uint256 trancheId;
    }

    /// `who` is the representative's side: the payer of a sale, the confirmer
    /// of a purchase. `toWho`: a sale part paid to `who` (its own toman).
    struct P {
        address who;
        uint88 amount;
        bool toWho;
        State state;
        uint64 since;
        uint64 disputedAt;
        uint8 reason;
        uint64 drawBlock;
        bool silenceReleases; // cleared when the confirmer confirms
        uint32 pausedAtSent; // the guard's pausedSeconds when marked sent
        uint128 toPayee;
        address judge1;
        address judge2;
        address refusedByPayer;
        address refusedByConfirmer;
    }

    /// What a funder sends in `data`: `who` is the payer (sale) or the
    /// confirmer (purchase); `payee` only for a sale.
    struct Leg {
        uint256 amount;
        address who;
        address payee;
    }

    ITomanIou public immutable iou;
    ITomanMembers public immutable members;
    ITomanSarrafs public immutable sarrafs;

    mapping(uint256 => D) internal _deals;
    mapping(uint256 => mapping(uint256 => P)) internal _parts;
    uint256 public dealCount;

    /// sarraf => representative => tranche => hawala set aside, not in a deal.
    mapping(address => mapping(address => mapping(uint256 => uint256))) public floatOf;
    /// account => tranche => hawala waiting to be claimed.
    mapping(address => mapping(uint256 => uint256)) public owed;
    /// Evidence hashes already used, anywhere in this contract.
    mapping(bytes32 => bool) public usedEvidence;

    /// Sarrafs who agreed to judge: the address, and above it (bit 160 up) the
    /// block it joined in.
    uint256[] internal _judgePool;
    mapping(address => uint256) internal _poolIndex; // index + 1

    bool private _busy;

    event DealOpened(
        uint256 indexed id,
        address indexed owner,
        address indexed sarraf,
        address customer,
        uint256 trancheId,
        uint256 amount,
        uint64 payBy,
        bool customerPays,
        address floatRep
    );
    event PartAdded(uint256 indexed id, uint256 partId, uint256 amount, address who, bool toWho);
    /// Every change of a part. `ref` is an evidence or reason hash, if any.
    event PartStatus(uint256 indexed id, uint256 partId, State state, address indexed by, bytes32 ref);
    /// Nobody answered in time: the part counts as received (its PartStatus
    /// Confirmed comes in the same transaction).
    event ReceivedBySilence(uint256 indexed id, uint256 partId);
    event Evidence(uint256 indexed id, uint256 partId, address indexed by, bytes32 hash);
    event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, uint64 drawBlock);
    event JudgesDrawn(uint256 indexed id, uint256 partId, address judge1, address judge2);
    event JudgeRefused(uint256 indexed id, uint256 partId, address indexed by, address refused, uint64 drawBlock);
    event DealPaid(uint256 indexed id);
    event PartClosed(uint256 indexed id, uint256 partId, uint256 toPayee, uint256 toOwner);
    event PayerAssigned(uint256 indexed id, uint256 partId, address payer);
    event FloatSet(address indexed sarraf, address indexed rep, uint256 indexed trancheId, uint256 amount);
    event JudgingSet(address indexed sarraf, bool on);
    event Owed(address indexed account, uint256 indexed trancheId, uint256 amount);
    event Claimed(address indexed account, uint256 indexed trancheId, uint256 amount);

    modifier nonReentrant() {
        _enter(); // a call, not inlined: the contract must fit EIP-170
        _;
        _busy = false;
    }

    function _enter() private {
        require(!_busy, "Toman: reentrancy");
        _busy = true;
    }

    /// `require` for a message used in several places, compiled once: the
    /// contract must fit EIP-170.
    function _check(bool ok, string memory why) private pure {
        require(ok, why);
    }

    constructor(ITomanIou iou_, ITomanMembers members_, ITomanSarrafs sarrafs_) {
        require(
            address(iou_) != address(0) && address(members_) != address(0) && address(sarrafs_) != address(0),
            "Toman: zero address"
        );
        iou = iou_;
        members = members_;
        sarrafs = sarrafs_;
    }

    // ------------------------------------------------------------------- fund

    /// @dev The only way in. `data` = abi.encode(uint8 kind, address other, uint256 finish, Leg[] legs):
    ///  KIND_SALE      from = the customer; other = the deal's sarraf; legs: payer (zero: to be
    ///                 assigned by the sarraf) and payee (the sarraf, or the payer for its own toman).
    ///  KIND_PURCHASE  from = the sarraf; other = the customer; legs: confirmer, payee zero.
    ///  KIND_FLOAT     from = the sarraf; other = the representative; no legs, finish zero.
    /// `finish` = 0 is a shop sale ({PAY_WINDOW}); else seconds, {PAY_WINDOW}..{MAX_FINISH}.
    function onERC1155Received(address, address from, uint256 id, uint256 amount, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        require(msg.sender == address(iou), "Toman: not hawala");
        require(from != address(0) && amount > 0 && data.length >= 128, "Toman: not a deal");
        (uint8 kind, address other, uint256 finish, Leg[] memory legs) =
            abi.decode(data, (uint8, address, uint256, Leg[]));
        if (kind == KIND_FLOAT) {
            require(legs.length == 0 && finish == 0, "Toman: not a float");
            require(other != from && members.sarrafOf(other) == from, "Toman: bad representative");
            _requireActive(from);
            _addFloat(from, other, id, amount);
        } else {
            require(kind == KIND_SALE || kind == KIND_PURCHASE, "Toman: unknown kind");
            _open(kind == KIND_SALE, from, other, id, amount, finish, legs);
        }
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert("Toman: one tranche per deal");
    }

    function _open(
        bool sale,
        address from,
        address other,
        uint256 tid,
        uint256 amount,
        uint256 finish,
        Leg[] memory legs
    ) internal {
        _check(legs.length > 0 && legs.length <= MAX_PARTS, "Toman: parts");
        if (finish == 0) finish = PAY_WINDOW;
        require(finish >= PAY_WINDOW && finish <= MAX_FINISH, "Toman: finish time");
        address sarraf = sale ? other : from;
        address customer = sale ? from : other;
        _check(customer != address(0) && customer != sarraf, "Toman: bad customer");
        _requireActive(sarraf);
        // A sarraf's own hawala reaches only its own members (the hand-out rule):
        // never sold here, bought only by its members.
        if (tid == uint256(uint160(from))) {
            _check(!sale && members.sarrafOf(customer) == from, "Toman: not your member");
        }
        (uint256 id, D storage d) = _newDeal(sarraf, customer, address(0), !sale, tid, amount, finish);
        uint256 sum;
        for (uint256 i; i < legs.length; ++i) {
            Leg memory l = legs[i];
            sum += l.amount;
            if (sale) {
                _check(l.who != customer && (l.who == address(0) || _ofSarraf(l.who, sarraf)), "Toman: bad payer");
                require(l.payee == sarraf || (l.payee == l.who && l.who != address(0)), "Toman: bad payee");
                _addPart(id, l.amount, l.who, l.payee != sarraf);
            } else {
                require(
                    l.who != customer && _ofSarraf(l.who, sarraf) && l.payee == address(0), "Toman: bad confirmer"
                );
                _addPart(id, l.amount, l.who, false);
            }
        }
        require(sum == amount, "Toman: parts do not add up");
        d.open = uint8(legs.length);
    }

    function _newDeal(
        address sarraf,
        address customer,
        address rep,
        bool customerPays,
        uint256 tid,
        uint256 amount,
        uint256 finish
    ) internal returns (uint256 id, D storage d) {
        id = ++dealCount;
        d = _deals[id];
        d.sarraf = sarraf;
        d.customer = customer;
        d.payBy = uint64(block.timestamp + finish);
        d.customerPays = customerPays;
        if (rep != address(0)) {
            d.fromFloat = true;
            d.floatRep = rep;
        }
        address cs = members.lastSarrafOf(customer);
        if (cs != address(0)) d.custSarraf = cs;
        d.trancheId = tid;
        _opened(id, d, amount);
    }

    function _opened(uint256 id, D storage d, uint256 amount) internal {
        emit DealOpened(id, _owner(d), d.sarraf, d.customer, d.trancheId, amount, d.payBy, d.customerPays, d.floatRep);
    }

    function _addPart(uint256 id, uint256 amount, address who, bool toWho) internal {
        require(amount > 0 && amount <= type(uint88).max, "Toman: zero part");
        // Only the first word is written: a 20-part deal must fit a sponsored call.
        D storage d = _deals[id];
        uint256 partId = d.count;
        d.count = uint8(partId + 1);
        P storage p = _parts[id][partId];
        p.who = who;
        p.amount = uint88(amount);
        if (toWho) p.toWho = true;
        emit PartAdded(id, partId, amount, who, toWho);
    }

    // ------------------------------------------------------------------ float

    /// @notice Flow 2: the representative reserves `amount` of its float for
    /// `customer`, who then has {PAY_WINDOW} to pay (or mark the toman sent).
    /// `cash`: the customer pays in cash, which leaves no bank receipt, so
    /// silence never releases this deal, whatever the customer marks it with.
    function openFromFloat(address sarraf, uint256 trancheId, uint256 amount, address customer, bool cash)
        external
        nonReentrant
        returns (uint256 id)
    {
        address rep = msg.sender;
        _check(customer != address(0) && customer != rep && customer != sarraf, "Toman: bad customer");
        uint256 left = floatOf[sarraf][rep][trancheId];
        require(amount > 0 && left >= amount, "Toman: float too small");
        _requireActive(sarraf);
        if (trancheId == uint256(uint160(sarraf))) {
            require(sarrafs.isLive(sarraf), "Toman: backing too low");
            _check(members.sarrafOf(customer) == sarraf, "Toman: not your member");
        }
        _setFloat(sarraf, rep, trancheId, left - amount);
        D storage d;
        (id, d) = _newDeal(sarraf, customer, rep, true, trancheId, amount, PAY_WINDOW);
        d.open = 1;
        if (cash) d.cash = true;
        _addPart(id, amount, rep, false);
    }

    /// @notice The sarraf takes back float that is not in a deal.
    function withdrawFloat(address rep, uint256 trancheId, uint256 amount) external nonReentrant {
        uint256 left = floatOf[msg.sender][rep][trancheId];
        require(amount > 0 && amount <= left, "Toman: not in the float");
        _setFloat(msg.sender, rep, trancheId, left - amount);
        iou.safeTransferFrom(address(this), msg.sender, trancheId, amount, "");
    }

    function _addFloat(address sarraf, address rep, uint256 trancheId, uint256 amount) internal {
        _setFloat(sarraf, rep, trancheId, floatOf[sarraf][rep][trancheId] + amount);
    }

    function _setFloat(address sarraf, address rep, uint256 trancheId, uint256 amount) internal {
        floatOf[sarraf][rep][trancheId] = amount;
        emit FloatSet(sarraf, rep, trancheId, amount);
    }

    // ------------------------------------------------------------- the sarraf

    /// @notice A sale's sarraf gives a Waiting part to another representative
    /// (zero: unassigned), e.g. when one declined. Only parts paid to the sarraf.
    function assignPayer(uint256 id, uint256 partId, address payer) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _waiting(id, partId);
        _check(msg.sender == d.sarraf, "Toman: not the sarraf");
        require(!d.customerPays && !p.toWho, "Toman: cannot reassign");
        _check(payer != d.customer && (payer == address(0) || _ofSarraf(payer, d.sarraf)), "Toman: bad payer");
        p.who = payer;
        emit PayerAssigned(id, partId, payer);
    }

    /// @notice A sale's sarraf splits `amount` off an unassigned Waiting part
    /// paid to it; the new part is unassigned too.
    function splitPart(uint256 id, uint256 partId, uint256 amount) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _waiting(id, partId);
        _check(msg.sender == d.sarraf, "Toman: not the sarraf");
        require(!d.customerPays && !p.toWho && p.who == address(0), "Toman: cannot split");
        require(amount > 0 && amount < p.amount, "Toman: bad amount");
        _check(d.count < MAX_PARTS, "Toman: parts");
        p.amount -= uint88(amount);
        d.open += 1;
        _addPart(id, amount, address(0), false);
    }

    // ---------------------------------------------------------------- parties

    /// @notice The payer says the toman went, with hashes of the receipt image
    /// and the tracking code (zero: none, e.g. cash). Once per part, and only
    /// before the deal's time: nothing moves the confirmer's clock afterwards.
    /// Only with both hashes does the confirmer's silence release the hawala.
    function markSent(uint256 id, uint256 partId, bytes32 receiptHash, bytes32 codeHash) external nonReentrant {
        uint256[] memory one = new uint256[](1);
        one[0] = partId;
        _markSent(id, one, receiptHash, codeHash);
    }

    /// @notice One payment that covers several parts of a deal (flow 1: the
    /// sarraf's part and the shop's own), with one receipt.
    function markSentMany(uint256 id, uint256[] calldata partIds, bytes32 receiptHash, bytes32 codeHash)
        external
        nonReentrant
    {
        require(partIds.length > 0, "Toman: no parts");
        _markSent(id, partIds, receiptHash, codeHash);
    }

    function _markSent(uint256 id, uint256[] memory partIds, bytes32 receiptHash, bytes32 codeHash) internal {
        D storage d = _deals[id];
        _check(block.timestamp < d.payBy, "Toman: too late");
        _useEvidence(receiptHash);
        _useEvidence(codeHash);
        bool releases = receiptHash != 0 && codeHash != 0 && !d.cash;
        (uint256 pausedSoFar,) = _pauses();
        for (uint256 i; i < partIds.length; ++i) {
            P storage p = _waiting(id, partIds[i]);
            _check(msg.sender == _payer(d, p), "Toman: not the payer");
            p.silenceReleases = releases;
            p.pausedAtSent = uint32(pausedSoFar);
            _move(id, partIds[i], p, State.Sent, receiptHash != 0 ? receiptHash : codeHash);
        }
    }

    /// @notice The receiver says the toman is in its account. Always open
    /// before Closed: it is also how the receiving side gives way.
    function confirm(uint256 id, uint256 partId) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _part(id, partId);
        require(msg.sender == _confirmer(d, p), "Toman: not the confirmer");
        State st = p.state;
        _requireState(st != State.Confirmed && st != State.Closed);
        if (st <= State.Sent) d.open -= 1;
        p.silenceReleases = false; // said, not assumed: {dispute} is over
        _received(id, partId, d, p);
    }

    function _received(uint256 id, uint256 partId, D storage d, P storage p) internal {
        d.confirmed += 1;
        _move(id, partId, p, State.Confirmed, 0);
        _release(id, d);
    }

    /// @notice The paying side gives way: the hawala goes back to its owner.
    /// Always open before the part is Confirmed or Closed, even in a dispute.
    /// An unassigned part may be returned by the deal's sarraf.
    function returnToOwner(uint256 id, uint256 partId) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _part(id, partId);
        address payer = _payer(d, p);
        _check(msg.sender == payer || (payer == address(0) && msg.sender == d.sarraf), "Toman: not the payer");
        _giveBack(id, partId, d, p);
    }

    /// @notice "There is a problem": either side of a part marked sent, or the
    /// hawala's owner (the sarraf, when a customer buys), until the part is
    /// paid out: also after {dueAt}, and also once {settle} counted it as
    /// received, while it waits for the deal's other parts.
    /// `reason`: 1 not received, 2 wrong amount, 3 wrong card, 4 receipt looks fake.
    function dispute(uint256 id, uint256 partId, uint8 reason, bytes32 evidenceHash) external nonReentrant {
        P storage p = _part(id, partId);
        D storage d = _deals[id];
        if (msg.sender != _owner(d)) _requireParty(d, p);
        _requireUnanswered(p, reason);
        _useEvidence(evidenceHash);
        if (evidenceHash != 0) emit Evidence(id, partId, msg.sender, evidenceHash);
        _openDispute(id, partId, p, reason, msg.sender);
    }

    /// @notice The confirmer's "not received", signed (EIP-712 `NotReceived`)
    /// and sent by anyone: for a confirmer whose own step nobody would pay for.
    /// It can only stop a release, at the same moments as {dispute}; a part is
    /// disputed once at most, so it works once.
    function disputeBySignature(uint256 id, uint256 partId, uint8 reason, bytes calldata confirmerSig)
        external
        nonReentrant
    {
        P storage p = _part(id, partId);
        _requireUnanswered(p, reason);
        address confirmer = _confirmer(_deals[id], p);
        require(_signed(confirmer, notReceivedDigest(id, partId, reason), confirmerSig), "Toman: not signed");
        _openDispute(id, partId, p, reason, confirmer);
    }

    /// @notice Either side adds evidence in the first {EVIDENCE_WINDOW} of a
    /// dispute (also when it went straight to Undecided).
    function addEvidence(uint256 id, uint256 partId, bytes32 evidenceHash) external nonReentrant {
        P storage p = _part(id, partId);
        _requireParty(_deals[id], p);
        _check(
            (p.state == State.Disputed || p.state == State.Undecided)
                && block.timestamp < p.disputedAt + EVIDENCE_WINDOW,
            "Toman: too late"
        );
        require(evidenceHash != 0, "Toman: no evidence");
        _useEvidence(evidenceHash);
        emit Evidence(id, partId, msg.sender, evidenceHash);
    }

    /// @notice Each side may refuse one of the drawn judges, once, in the
    /// {EVIDENCE_WINDOW}. The other judge moves to the first turn and a new
    /// second one is drawn ({drawJudges}) from a block not yet made.
    function refuseJudge(uint256 id, uint256 partId, address name) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _part(id, partId);
        _check(p.state == State.Disputed && block.timestamp < p.disputedAt + EVIDENCE_WINDOW, "Toman: too late");
        // A draw still to come has a hash anyone may already have read: refusing
        // now would throw away a result the caller can see.
        require(p.drawBlock == 0, "Toman: draw first");
        require(name != address(0) && (name == p.judge1 || name == p.judge2), "Toman: not a judge");
        if (msg.sender == _payer(d, p)) {
            _check(p.refusedByPayer == address(0), "Toman: already refused");
            p.refusedByPayer = name;
        } else {
            _check(msg.sender == _confirmer(d, p), "Toman: not a party");
            _check(p.refusedByConfirmer == address(0), "Toman: already refused");
            p.refusedByConfirmer = name;
        }
        if (name == p.judge1) p.judge1 = p.judge2;
        p.judge2 = address(0);
        p.drawBlock = uint64(block.number + 1);
        emit JudgeRefused(id, partId, msg.sender, name, p.drawBlock);
    }

    /// @notice Anyone draws the judges a dispute (or a refusal) is waiting
    /// for, once the committed block exists. Its hash is the seed: unknown to
    /// whoever opened the dispute, and fixed, so the caller cannot choose
    /// (a sequencer still has some influence on Celo), nor can a sarraf by
    /// leaving or joining the pool ({_draw}). Once the hash is gone
    /// (256 blocks, or 8191 where EIP-2935 keeps them, as on Celo) a new block
    /// is committed instead: a reroll, so the parties' apps (or a keeper)
    /// should draw as soon as they can. With nobody left to
    /// judge the part is Undecided.
    function drawJudges(uint256 id, uint256 partId) external nonReentrant {
        P storage p = _part(id, partId);
        uint256 at = p.drawBlock;
        require(p.state == State.Disputed && at != 0 && block.number > at, "Toman: nothing to draw");
        bytes32 h = _hashOf(at);
        if (h == 0) {
            p.drawBlock = uint64(block.number + 1);
            return;
        }
        p.drawBlock = 0;
        _draw(id, p, keccak256(abi.encode(h, id, partId)), at);
        emit JudgesDrawn(id, partId, p.judge1, p.judge2);
        if (p.judge1 == address(0)) _move(id, partId, p, State.Undecided, 0);
    }

    /// @notice The judge whose turn it is divides the part: `toPayee` to the
    /// payee, the rest to the owner. Final, and carried out at once.
    function decide(uint256 id, uint256 partId, uint256 toPayee, bytes32 reasonHash) external nonReentrant {
        P storage p = _part(id, partId);
        _requireState(p.state == State.Disputed);
        _check(toPayee <= p.amount, "Toman: more than the part");
        require(msg.sender == judgeNow(id, partId), "Toman: not the judge");
        D storage d = _deals[id];
        require(_active(msg.sender), "Toman: judge not eligible");
        emit PartStatus(id, partId, State.Disputed, msg.sender, reasonHash);
        _close(id, partId, d, p, toPayee);
    }

    /// @notice A split both sides signed (EIP-712 `Split`; ERC-1271 for
    /// contract accounts). A side calling this itself may leave its own
    /// signature empty. Open in a dispute and after two judges failed.
    function splitBySignatures(
        uint256 id,
        uint256 partId,
        uint256 toPayee,
        bytes calldata payerSig,
        bytes calldata confirmerSig
    ) external nonReentrant {
        D storage d = _deals[id];
        P storage p = _part(id, partId);
        _requireState(p.state == State.Disputed || p.state == State.Undecided);
        _check(toPayee <= p.amount, "Toman: more than the part");
        bytes32 digest = splitDigest(id, partId, toPayee);
        require(
            _signed(_payer(d, p), digest, payerSig) && _signed(_confirmer(d, p), digest, confirmerSig),
            "Toman: not signed by both"
        );
        _close(id, partId, d, p, toPayee);
    }

    // --------------------------------------------------------------- timeouts

    /// @notice When {settle} may next act on a part (0 = never). For a Sent
    /// part: {CONFIRM_WINDOW} after it was marked, plus every paused second
    /// since. During a pause this assumes the pause runs its full length; if it
    /// is ended early, the time comes earlier by as much.
    function dueAt(uint256 id, uint256 partId) public view returns (uint256) {
        if (partId >= _deals[id].count) return 0;
        P storage p = _parts[id][partId];
        State st = p.state;
        if (st == State.Waiting) return _deals[id].payBy;
        if (st == State.Sent) {
            (uint256 soFar, uint256 until) = _pauses();
            uint256 due = uint256(p.since) + CONFIRM_WINDOW + (soFar - p.pausedAtSent);
            if (until <= block.timestamp) return due;
            due += until - block.timestamp;
            return due > until ? due : until; // never while paused
        }
        if (st == State.Disputed) return p.disputedAt + EVIDENCE_WINDOW + JUDGE_WINDOW * (p.judge2 != address(0) ? 2 : 1);
        return 0;
    }

    /// @notice Apply what time means. Anyone, once {dueAt} has passed:
    ///   Waiting past the deal's time  -> back to the owner
    ///   Sent, no answer, both hashes   -> counted as received, and paid out
    ///                                     with the deal's other parts
    ///   Sent, no answer, cash or a hash missing -> disputed
    ///   Disputed, judges silent        -> Undecided
    function settle(uint256 id, uint256 partId) external nonReentrant {
        uint256 due = dueAt(id, partId);
        require(due != 0 && block.timestamp >= due, "Toman: not due");
        P storage p = _parts[id][partId];
        State st = p.state;
        if (st == State.Waiting) _giveBack(id, partId, _deals[id], p);
        else if (st == State.Sent) {
            if (!p.silenceReleases) return _openDispute(id, partId, p, 0, msg.sender);
            D storage d = _deals[id];
            d.open -= 1;
            emit ReceivedBySilence(id, partId);
            _received(id, partId, d, p);
        }
        else _move(id, partId, p, State.Undecided, 0);
    }

    /// @notice Anyone pays out the deal's Confirmed parts once none is
    /// Waiting or Sent (a dispute opening does not do it, to stay cheap).
    function payOut(uint256 id) external nonReentrant {
        D storage d = _deals[id];
        require(d.open == 0 && d.confirmed != 0, "Toman: nothing to pay");
        _release(id, d);
    }

    // ----------------------------------------------------------------- judges

    /// @notice A certified sarraf agrees (or stops agreeing) to judge.
    /// Stopping does not take it off disputes it was already drawn for. It
    /// judges only disputes whose draw was committed after it joined.
    function setJudging(bool on) external nonReentrant {
        uint256 idx = _poolIndex[msg.sender];
        if (on) {
            require(idx == 0, "Toman: already judging");
            require(_active(msg.sender), "Toman: not certified");
            require(_judgePool.length < MAX_JUDGE_POOL, "Toman: judge pool full");
            _judgePool.push(block.number << 160 | uint160(msg.sender));
            _poolIndex[msg.sender] = _judgePool.length;
        } else {
            require(idx != 0, "Toman: not judging");
            _removeJudge(msg.sender, idx);
        }
        emit JudgingSet(msg.sender, on);
    }

    /// @notice Anyone takes a sarraf that is no longer certified, or is
    /// suspended, out of the pool.
    function pruneJudge(address sarraf) external {
        uint256 idx = _poolIndex[sarraf];
        require(idx != 0 && !_active(sarraf), "Toman: still eligible");
        _removeJudge(sarraf, idx);
        emit JudgingSet(sarraf, false);
    }

    function judgePoolSize() external view returns (uint256) {
        return _judgePool.length;
    }

    function judgeAt(uint256 i) external view returns (address) {
        return address(uint160(_judgePool[i]));
    }

    function isJudging(address sarraf) external view returns (bool) {
        return _poolIndex[sarraf] != 0;
    }

    /// @notice Who may decide the part now (zero: nobody).
    function judgeNow(uint256 id, uint256 partId) public view returns (address) {
        if (partId >= _deals[id].count) return address(0);
        P storage p = _parts[id][partId];
        if (p.state != State.Disputed) return address(0);
        uint256 start = p.disputedAt + EVIDENCE_WINDOW;
        if (block.timestamp < start) return address(0);
        if (block.timestamp < start + JUDGE_WINDOW) return p.judge1;
        if (block.timestamp < start + 2 * JUDGE_WINDOW) return p.judge2;
        return address(0);
    }

    // ----------------------------------------------------------------- claims

    /// @notice Take hawala that could not be delivered, in parts if a limit
    /// allows only that much at a time.
    function claim(uint256 trancheId, uint256 amount) external nonReentrant {
        require(amount > 0 && amount <= owed[msg.sender][trancheId], "Toman: nothing to claim");
        owed[msg.sender][trancheId] -= amount;
        iou.safeTransferFrom(address(this), msg.sender, trancheId, amount, "");
        emit Claimed(msg.sender, trancheId, amount);
    }

    // ------------------------------------------------------------------ views

    function dealOf(uint256 id) external view returns (Deal memory v) {
        D storage d = _deals[id];
        v.owner = _owner(d);
        v.sarraf = d.sarraf;
        v.customer = d.customer;
        v.floatRep = d.floatRep;
        v.custSarraf = d.custSarraf;
        v.trancheId = d.trancheId;
        v.payBy = d.payBy;
        v.customerPays = d.customerPays;
        v.fromFloat = d.fromFloat;
        v.cash = d.cash;
        v.open = d.open;
        v.confirmed = d.confirmed;
    }

    function partOf(uint256 id, uint256 partId) external view returns (Part memory v) {
        D storage d = _deals[id];
        P storage p = _part(id, partId);
        v.amount = p.amount;
        v.toPayee = p.toPayee;
        v.payer = _payer(d, p);
        v.confirmer = _confirmer(d, p);
        v.payee = _payee(d, p);
        v.state = p.state;
        v.since = p.since;
        v.disputedAt = p.disputedAt;
        v.reason = p.reason;
        v.drawBlock = p.drawBlock;
        v.judge1 = p.judge1;
        v.judge2 = p.judge2;
        v.refusedByPayer = p.refusedByPayer;
        v.refusedByConfirmer = p.refusedByConfirmer;
        v.silenceReleases = p.silenceReleases;
    }

    function partCount(uint256 id) external view returns (uint256) {
        return _deals[id].count;
    }

    function splitDigest(uint256 id, uint256 partId, uint256 toPayee) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(SPLIT_TYPEHASH, id, partId, toPayee)));
    }

    function notReceivedDigest(uint256 id, uint256 partId, uint8 reason) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(NOT_RECEIVED_TYPEHASH, id, partId, reason)));
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Dovizir TomanEscrow"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    // -------------------------------------------------------------- internals

    function _owner(D storage d) internal view returns (address) {
        return d.customerPays ? d.sarraf : d.customer;
    }

    function _payer(D storage d, P storage p) internal view returns (address) {
        return d.customerPays ? d.customer : p.who;
    }

    function _confirmer(D storage d, P storage p) internal view returns (address) {
        return d.customerPays ? p.who : d.customer;
    }

    function _payee(D storage d, P storage p) internal view returns (address) {
        if (d.customerPays) return d.customer;
        return p.toWho ? p.who : d.sarraf;
    }

    function _requireParty(D storage d, P storage p) internal view {
        _check(msg.sender == _payer(d, p) || msg.sender == _confirmer(d, p), "Toman: not a party");
    }

    function _part(uint256 id, uint256 partId) internal view returns (P storage) {
        require(partId < _deals[id].count, "Toman: no such part");
        return _parts[id][partId];
    }

    function _waiting(uint256 id, uint256 partId) internal view returns (P storage p) {
        p = _part(id, partId);
        _requireState(p.state == State.Waiting);
    }

    function _move(uint256 id, uint256 partId, P storage p, State st, bytes32 ref) internal {
        _moveBy(id, partId, p, st, ref, msg.sender);
    }

    function _moveBy(uint256 id, uint256 partId, P storage p, State st, bytes32 ref, address by) internal {
        p.state = st;
        p.since = uint64(block.timestamp);
        emit PartStatus(id, partId, st, by, ref);
    }

    /// The protocol's pauses: seconds paused so far, and when the current (or
    /// last) one ends. Read from the token's own guard, the one that stops payouts.
    function _pauses() internal view returns (uint256 soFar, uint256 until) {
        address g = iou.guard();
        if (g == address(0)) return (0, 0);
        return (ITomanPause(g).pausedSeconds(), ITomanPause(g).pausedUntil());
    }

    function _useEvidence(bytes32 h) internal {
        if (h == 0) return;
        require(!usedEvidence[h], "Toman: evidence already used");
        usedEvidence[h] = true;
    }

    function _giveBack(uint256 id, uint256 partId, D storage d, P storage p) internal {
        State st = p.state;
        _requireState(st != State.Confirmed && st != State.Closed);
        _close(id, partId, d, p, 0);
    }

    /// Marked sent and the confirmer never said it arrived: still Sent, or
    /// counted as received by silence and not paid out yet.
    function _requireUnanswered(P storage p, uint8 reason) internal view {
        _requireState(p.state == State.Sent || (p.state == State.Confirmed && p.silenceReleases));
        require(reason >= 1 && reason <= 4, "Toman: reason");
    }

    function _requireState(bool ok) internal pure {
        require(ok, "Toman: wrong state");
    }

    function _openDispute(uint256 id, uint256 partId, P storage p, uint8 reason, address by) internal {
        if (p.state == State.Sent) _deals[id].open -= 1;
        else _deals[id].confirmed -= 1; // counted by silence, not paid yet
        p.disputedAt = uint64(block.timestamp);
        p.reason = reason;
        // Judges come from the hash of a block not yet made ({drawJudges}).
        p.drawBlock = uint64(block.number + 1);
        _moveBy(id, partId, p, State.Disputed, 0, by);
        emit Disputed(id, partId, by, reason, p.drawBlock);
    }

    /// Block `at`'s hash: the opcode for the last 256 blocks, then EIP-2935's
    /// history where the chain has it (zero where it has none, or past it).
    function _hashOf(uint256 at) internal view returns (bytes32 h) {
        h = blockhash(at);
        if (h != 0 || block.number - at > HISTORY_BLOCKS) return h;
        (bool ok, bytes memory r) = HASH_HISTORY.staticcall(abi.encode(at));
        if (ok && r.length == 32) h = abi.decode(r, (bytes32));
    }

    /// Fill the empty judge slots from the pool: in it before block `at` (the
    /// one whose hash is the seed), certified, not suspended, not the deal's
    /// sarraf, not a sarraf of the customer ({_mayJudge}), not a party, not
    /// already drawn or refused for this part. Uniform over those that pass; a
    /// slot stays empty when nobody is left.
    ///
    /// The seed gives every address a rank of its own and the highest win, so
    /// the pool's order means nothing, and a sarraf that leaves, is pruned or
    /// comes back once the hash is known changes no rank: it only loses its own
    /// turn to the next one.
    function _draw(uint256 id, P storage p, bytes32 seed, uint256 at) internal {
        D storage d = _deals[id];
        address[4] memory skip = [p.judge1, p.judge2, p.refusedByPayer, p.refusedByConfirmer];
        uint256 n = _judgePool.length;
        // Rank in the upper 96 bits, address below; 0: joined too late, or used up.
        uint256[] memory cand = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            uint256 e = _judgePool[i];
            if (e >> 160 >= at) continue;
            e = uint160(e);
            uint256 rank;
            assembly ("memory-safe") {
                // keccak256(abi.encode(seed, address)), in scratch space.
                mstore(0, seed)
                mstore(32, e)
                rank := keccak256(0, 64)
            }
            cand[i] = rank >> 160 << 160 | e;
        }
        // Who may not judge, and certification, are asked only of the one
        // picked; if it fails the next is taken, so the result is uniform over
        // those that pass.
        while (p.judge2 == address(0)) {
            uint256 best;
            uint256 pick;
            for (uint256 i; i < n; ++i) {
                if (cand[i] > best) (best, pick) = (cand[i], i);
            }
            if (best == 0) return;
            cand[pick] = 0;
            address c = address(uint160(best));
            uint256 k;
            while (k < 4 && c != skip[k]) ++k;
            if (k != 4 || !_mayJudge(c, d, p)) continue;
            if (p.judge1 == address(0)) p.judge1 = c;
            else p.judge2 = c;
        }
    }

    /// Who can be drawn. Never the parties (customer, `who`, the sarraf), the
    /// customer's sarraf when the deal opened or now, or one that ever removed
    /// the customer: taking it off the list does not make a sarraf its judge.
    /// A sarraf the customer left by itself can be drawn, or the customer could
    /// use up the honest ones. Asked at the draw only: joining a judge that was
    /// drawn must not take the case from it.
    function _mayJudge(address j, D storage d, P storage p) internal view returns (bool) {
        return j != d.sarraf && j != d.customer && j != p.who && j != d.custSarraf
            && !members.boundTo(d.customer, j) && _active(j);
    }

    function _removeJudge(address sarraf, uint256 idx) internal {
        uint256 last = _judgePool.length;
        if (idx != last) {
            uint256 moved = _judgePool[last - 1];
            _judgePool[idx - 1] = moved;
            _poolIndex[address(uint160(moved))] = idx;
        }
        _judgePool.pop();
        delete _poolIndex[sarraf];
    }

    /// Pay `toPayee` to the payee and the rest to the owner, now.
    function _close(uint256 id, uint256 partId, D storage d, P storage p, uint256 toPayee) internal {
        if (p.state <= State.Sent) d.open -= 1;
        uint256 amount = p.amount;
        if (toPayee != 0) p.toPayee = uint128(toPayee);
        _move(id, partId, p, State.Closed, 0);
        emit PartClosed(id, partId, toPayee, amount - toPayee);
        _pay(_payee(d, p), d.trancheId, toPayee);
        _toOwner(d, amount - toPayee);
        _release(id, d);
    }

    function _toOwner(D storage d, uint256 amount) internal {
        if (amount == 0) return;
        if (d.fromFloat) {
            _addFloat(d.sarraf, d.floatRep, d.trancheId, amount);
        } else {
            _pay(_owner(d), d.trancheId, amount);
        }
    }

    /// Once nothing is Waiting or Sent, pay every Confirmed part (one transfer per payee).
    function _release(uint256 id, D storage d) internal {
        if (d.open != 0 || d.confirmed == 0) return;
        d.confirmed = 0;
        mapping(uint256 => P) storage ps = _parts[id];
        uint256 n = d.count;
        address[] memory to = new address[](n);
        uint256[] memory sum = new uint256[](n);
        uint256 m;
        for (uint256 i; i < n; ++i) {
            P storage p = ps[i];
            if (p.state != State.Confirmed) continue;
            p.state = State.Closed; // a confirmed part pays its whole amount
            address payee = _payee(d, p);
            uint256 k;
            while (k < m && to[k] != payee) ++k;
            if (k == m) to[m++] = payee;
            sum[k] += p.amount;
        }
        emit DealPaid(id);
        for (uint256 k; k < m; ++k) {
            _pay(to[k], d.trancheId, sum[k]);
        }
    }

    function _pay(address to, uint256 trancheId, uint256 amount) internal {
        if (amount == 0) return;
        // As in ShopEscrow: a capped allowance so a recipient cannot take the
        // gas booking needs; nothing demanded up front.
        uint256 gasBefore = gasleft();
        try iou.safeTransferFrom{gas: PAY_GAS}(address(this), to, trancheId, amount, "") {}
        catch (bytes memory reason) {
            // Silence is what running out of gas looks like: book it only if the
            // full allowance was given, so a caller cannot starve a payout into `owed`.
            require(reason.length != 0 || gasBefore >= PAY_GAS + PAY_RESERVE, "Toman: more gas");
            owed[to][trancheId] += amount;
            emit Owed(to, trancheId, amount);
        }
    }

    function _signed(address signer, bytes32 digest, bytes calldata sig) internal view returns (bool) {
        if (signer == address(0)) return false;
        if (sig.length == 0) return msg.sender == signer;
        if (signer.code.length > 0) {
            (bool ok, bytes memory ret) =
                signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, sig)));
            return ok && ret.length >= 32 && abi.decode(ret, (bytes4)) == IERC1271.isValidSignature.selector;
        }
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return false;
        address got = ecrecover(digest, v, r, s);
        return got != address(0) && got == signer;
    }

    function _ofSarraf(address a, address sarraf) internal view returns (bool) {
        return a == sarraf || members.sarrafOf(a) == sarraf;
    }

    function _active(address sarraf) internal view returns (bool) {
        return sarrafs.isCertified(sarraf) && !sarrafs.isSuspended(sarraf);
    }

    function _requireActive(address sarraf) internal view {
        require(_active(sarraf), "Toman: sarraf not certified");
    }
}
