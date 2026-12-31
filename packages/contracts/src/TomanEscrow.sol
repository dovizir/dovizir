// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ITomanIou {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
}

interface ITomanMembers {
    function sarrafOf(address member) external view returns (address);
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
/// it is not in a deal.
///
/// A part is Waiting → Sent → Confirmed, or Disputed (by either side, or by
/// itself 48 hours after Sent: silence NEVER releases hawala) → divided by a
/// second sarraf; after two silent judges it is Undecided and moves only when
/// both sides sign the same split. Either side may give way alone at any time
/// before the part closes: the payer returns the hawala to its owner, the
/// confirmer confirms. Nobody takes hawala back while a part is Sent.
///
/// Confirmed parts are paid out together once no part of the deal is still
/// Waiting or Sent; a disputed part does not hold the others back.
///
/// The maintainer has NO power over a deal. The protocol pause only delays
/// payouts: a payout the recipient cannot take (paused, recovery words needed,
/// a wallet cap) is booked in {owed} and claimed later; it never reverts the
/// step and never goes to the other side.
///
/// Stored: amounts, times, parties and hashes of evidence. Never names, card
/// numbers or toman balances. An evidence hash (receipt image, tracking code)
/// is accepted once in this whole contract ({usedEvidence}).
///
/// This contract must be on the IouToken's holding-gate exempt list, on the
/// paymaster's target list and be the ReservePool's `handOutEscrow`.
contract TomanEscrow {
    // ------------------------------------------------------- fixed by design

    /// A shop sale's time to mark the toman sent; also a float reservation.
    uint256 public constant PAY_WINDOW = 15 minutes;
    /// The longest finish time a deal may carry (5 working days, as calendar days).
    uint256 public constant MAX_FINISH = 7 days;
    /// After Sent: the confirmer's time; then the part is disputed by itself.
    uint256 public constant CONFIRM_WINDOW = 48 hours;
    /// After a dispute opens: both sides add evidence and may refuse a judge.
    uint256 public constant EVIDENCE_WINDOW = 24 hours;
    /// Each judge's time to decide.
    uint256 public constant JUDGE_WINDOW = 3 days;
    uint256 public constant MAX_JUDGES = 2;
    uint256 public constant MAX_PARTS = 40;
    /// Sarrafs who agreed to judge, at most (bounds the draw's gas).
    uint256 public constant MAX_JUDGE_POOL = 32;
    /// Gas for one payout, and what must be left over to book it if it fails.
    uint256 internal constant PAY_GAS = 150_000;
    uint256 internal constant PAY_RESERVE = 60_000;

    uint8 internal constant KIND_SALE = 1; // flows 1, 3: the customer funds
    uint8 internal constant KIND_PURCHASE = 2; // flow 4: the sarraf funds
    uint8 internal constant KIND_FLOAT = 3; // flow 2: the sarraf sets hawala aside

    bytes32 public constant SPLIT_TYPEHASH = keccak256("Split(uint256 dealId,uint256 partId,uint256 toPayee)");

    enum State {
        None,
        Waiting, //   toman not yet marked sent
        Sent, //      marked sent; the confirmer's turn
        Confirmed, // waiting for the deal's other parts, then paid
        Disputed, //  evidence, then a second sarraf divides it
        Undecided, // two judges failed: only both sides' signatures move it
        Closed
    }

    struct Deal {
        address owner; //    whose hawala: gets back what is not paid
        address sarraf; //   the deal's sarraf (its representatives pay or receive)
        address customer;
        address floatRep; // flow 2: returns go back to this rep's float
        uint256 trancheId;
        uint64 payBy; //     Waiting parts may be returned from then on
        bool customerPays; // flows 2, 4
        bool fromFloat;
        uint16 open; //      parts Waiting or Sent
        uint16 confirmed; // parts Confirmed and not yet paid
    }

    struct Part {
        uint128 amount;
        uint128 toPayee; // the outcome, once Closed
        address payer;
        State state;
        uint64 since; // when `state` began
        address confirmer;
        uint64 disputedAt;
        uint8 reason;
        address payee;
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

    mapping(uint256 => Deal) internal _deals;
    mapping(uint256 => Part[]) internal _parts;
    uint256 public dealCount;

    /// sarraf => representative => tranche => hawala set aside, not in a deal.
    mapping(address => mapping(address => mapping(uint256 => uint256))) public floatOf;
    /// account => tranche => hawala waiting to be claimed.
    mapping(address => mapping(uint256 => uint256)) public owed;
    /// Evidence hashes already used, anywhere in this contract.
    mapping(bytes32 => bool) public usedEvidence;

    /// Sarrafs who agreed to judge.
    address[] internal _judgePool;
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
    event PartAdded(uint256 indexed id, uint256 partId, uint256 amount, address payer, address confirmer, address payee);
    /// Every change of a part. `ref` is an evidence or reason hash, if any.
    event PartStatus(uint256 indexed id, uint256 partId, State state, address indexed by, bytes32 ref);
    event Evidence(uint256 indexed id, uint256 partId, address indexed by, bytes32 hash);
    event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, address judge1, address judge2);
    event JudgeRefused(uint256 indexed id, uint256 partId, address indexed by, address refused, address replacement);
    event PartClosed(uint256 indexed id, uint256 partId, uint256 toPayee, uint256 toOwner);
    event PayerAssigned(uint256 indexed id, uint256 partId, address payer);
    event FloatSet(address indexed sarraf, address indexed rep, uint256 indexed trancheId, uint256 amount);
    event JudgingSet(address indexed sarraf, bool on);
    event Owed(address indexed account, uint256 indexed trancheId, uint256 amount);
    event Claimed(address indexed account, uint256 indexed trancheId, uint256 amount);

    modifier nonReentrant() {
        require(!_busy, "Toman: reentrancy");
        _busy = true;
        _;
        _busy = false;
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
            require(other != address(0) && other != from, "Toman: bad representative");
            _requireActive(from);
            floatOf[from][other][id] += amount;
            emit FloatSet(from, other, id, floatOf[from][other][id]);
        } else {
            require(kind == KIND_SALE || kind == KIND_PURCHASE, "Toman: unknown kind");
            _open(kind, from, other, id, amount, finish, legs);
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
        uint8 kind,
        address from,
        address other,
        uint256 tid,
        uint256 amount,
        uint256 finish,
        Leg[] memory legs
    ) internal {
        require(legs.length > 0 && legs.length <= MAX_PARTS, "Toman: parts");
        if (finish == 0) finish = PAY_WINDOW;
        require(finish >= PAY_WINDOW && finish <= MAX_FINISH, "Toman: finish time");
        bool sale = kind == KIND_SALE;
        address sarraf = sale ? other : from;
        address customer = sale ? from : other;
        require(customer != address(0) && customer != sarraf, "Toman: bad customer");
        _requireActive(sarraf);
        // A sarraf's own hawala reaches only its own members (the hand-out rule):
        // never sold here, bought only by its members.
        if (tid == uint256(uint160(from))) {
            require(!sale && members.sarrafOf(customer) == from, "Toman: not your member");
        }
        uint256 id = ++dealCount;
        Deal storage d = _deals[id];
        d.owner = from;
        d.sarraf = sarraf;
        d.customer = customer;
        d.trancheId = tid;
        d.payBy = uint64(block.timestamp + finish);
        d.customerPays = !sale;
        emit DealOpened(id, from, sarraf, customer, tid, amount, d.payBy, !sale, address(0));
        uint256 sum;
        for (uint256 i; i < legs.length; ++i) {
            Leg memory l = legs[i];
            require(l.amount > 0 && l.amount <= type(uint128).max, "Toman: zero part");
            sum += l.amount;
            if (sale) {
                require(l.who != customer, "Toman: payer is the customer");
                require(l.payee == sarraf || (l.payee == l.who && l.who != address(0)), "Toman: bad payee");
                _addPart(id, l.amount, l.who, customer, l.payee);
            } else {
                require(l.who != address(0) && l.who != customer && l.payee == address(0), "Toman: bad confirmer");
                _addPart(id, l.amount, customer, l.who, customer);
            }
        }
        require(sum == amount, "Toman: parts do not add up");
        d.open = uint16(legs.length);
    }

    function _addPart(uint256 id, uint256 amount, address payer, address confirmer, address payee) internal {
        Part storage p = _parts[id].push();
        p.amount = uint128(amount);
        p.payer = payer;
        p.confirmer = confirmer;
        p.payee = payee;
        p.state = State.Waiting;
        p.since = uint64(block.timestamp);
        emit PartAdded(id, _parts[id].length - 1, amount, payer, confirmer, payee);
    }

    // ------------------------------------------------------------------ float

    /// @notice Flow 2: the representative reserves `amount` of its float for
    /// `customer`, who then has {PAY_WINDOW} to pay (or mark the toman sent).
    function openFromFloat(address sarraf, uint256 trancheId, uint256 amount, address customer)
        external
        nonReentrant
        returns (uint256 id)
    {
        address rep = msg.sender;
        require(amount > 0 && amount <= type(uint128).max, "Toman: zero amount");
        require(customer != address(0) && customer != rep && customer != sarraf, "Toman: bad customer");
        uint256 left = floatOf[sarraf][rep][trancheId];
        require(left >= amount, "Toman: float too small");
        _requireActive(sarraf);
        if (trancheId == uint256(uint160(sarraf))) {
            require(sarrafs.isLive(sarraf), "Toman: backing too low");
            require(members.sarrafOf(customer) == sarraf, "Toman: not your member");
        }
        floatOf[sarraf][rep][trancheId] = left - amount;
        id = ++dealCount;
        Deal storage d = _deals[id];
        d.owner = sarraf;
        d.sarraf = sarraf;
        d.customer = customer;
        d.floatRep = rep;
        d.trancheId = trancheId;
        d.payBy = uint64(block.timestamp + PAY_WINDOW);
        d.customerPays = true;
        d.fromFloat = true;
        d.open = 1;
        emit DealOpened(id, sarraf, sarraf, customer, trancheId, amount, d.payBy, true, rep);
        emit FloatSet(sarraf, rep, trancheId, left - amount);
        _addPart(id, amount, customer, rep, customer);
    }

    /// @notice The sarraf takes back float that is not in a deal.
    function withdrawFloat(address rep, uint256 trancheId, uint256 amount) external nonReentrant {
        uint256 left = floatOf[msg.sender][rep][trancheId];
        require(amount > 0 && amount <= left, "Toman: not in the float");
        floatOf[msg.sender][rep][trancheId] = left - amount;
        emit FloatSet(msg.sender, rep, trancheId, left - amount);
        iou.safeTransferFrom(address(this), msg.sender, trancheId, amount, "");
    }

    // ------------------------------------------------------------- the sarraf

    /// @notice A sale's sarraf gives a Waiting part to another representative
    /// (zero: unassigned), e.g. when one declined. Only parts paid to the sarraf.
    function assignPayer(uint256 id, uint256 partId, address payer) external nonReentrant {
        Deal storage d = _deals[id];
        Part storage p = _waiting(id, partId);
        require(msg.sender == d.sarraf, "Toman: not the sarraf");
        require(!d.customerPays && p.payee == d.sarraf, "Toman: cannot reassign");
        require(payer != d.customer, "Toman: payer is the customer");
        p.payer = payer;
        emit PayerAssigned(id, partId, payer);
    }

    /// @notice A sale's sarraf splits `amount` off an unassigned Waiting part
    /// paid to it; the new part is unassigned too.
    function splitPart(uint256 id, uint256 partId, uint256 amount) external nonReentrant {
        Deal storage d = _deals[id];
        Part storage p = _waiting(id, partId);
        require(msg.sender == d.sarraf, "Toman: not the sarraf");
        require(!d.customerPays && p.payee == d.sarraf && p.payer == address(0), "Toman: cannot split");
        require(amount > 0 && amount < p.amount, "Toman: bad amount");
        require(_parts[id].length < MAX_PARTS, "Toman: parts");
        p.amount -= uint128(amount);
        address confirmer = p.confirmer;
        address payee = p.payee;
        d.open += 1;
        _addPart(id, amount, address(0), confirmer, payee);
    }

    // ---------------------------------------------------------------- parties

    /// @notice The payer says the toman went, with hashes of the receipt image
    /// and the tracking code (zero: none, e.g. cash). One payment may cover
    /// several parts of a deal.
    function markSent(uint256 id, uint256 partId, bytes32 receiptHash, bytes32 codeHash) external nonReentrant {
        uint256[] memory one = new uint256[](1);
        one[0] = partId;
        _markSent(id, one, receiptHash, codeHash);
    }

    function markSentMany(uint256 id, uint256[] calldata partIds, bytes32 receiptHash, bytes32 codeHash)
        external
        nonReentrant
    {
        require(partIds.length > 0, "Toman: no parts");
        _markSent(id, partIds, receiptHash, codeHash);
    }

    function _markSent(uint256 id, uint256[] memory partIds, bytes32 receiptHash, bytes32 codeHash) internal {
        require(block.timestamp < _deals[id].payBy, "Toman: too late");
        _useEvidence(receiptHash);
        _useEvidence(codeHash);
        for (uint256 i; i < partIds.length; ++i) {
            Part storage p = _waiting(id, partIds[i]);
            require(msg.sender == p.payer, "Toman: not the payer");
            _move(id, partIds[i], p, State.Sent, receiptHash != 0 ? receiptHash : codeHash);
        }
    }

    /// @notice The receiver says the toman is in its account. Always open
    /// before Closed: it is also how the receiving side gives way.
    function confirm(uint256 id, uint256 partId) external nonReentrant {
        Part storage p = _part(id, partId);
        require(msg.sender == p.confirmer, "Toman: not the confirmer");
        State st = p.state;
        require(st != State.Confirmed && st != State.Closed, "Toman: wrong state");
        Deal storage d = _deals[id];
        if (st == State.Waiting || st == State.Sent) d.open -= 1;
        d.confirmed += 1;
        _move(id, partId, p, State.Confirmed, 0);
        _release(id, d);
    }

    /// @notice The paying side gives way: the hawala goes back to its owner.
    /// Always open before the part is Confirmed or Closed, even in a dispute.
    /// An unassigned part may be returned by the deal's sarraf.
    function returnToOwner(uint256 id, uint256 partId) external nonReentrant {
        Part storage p = _part(id, partId);
        Deal storage d = _deals[id];
        require(msg.sender == p.payer || (p.payer == address(0) && msg.sender == d.sarraf), "Toman: not the payer");
        _giveBack(id, partId, d, p);
    }

    /// @notice "There is a problem": either side of a Sent part.
    /// `reason`: 1 not received, 2 wrong amount, 3 wrong card, 4 receipt looks fake.
    function dispute(uint256 id, uint256 partId, uint8 reason, bytes32 evidenceHash) external nonReentrant {
        Part storage p = _part(id, partId);
        require(msg.sender == p.payer || msg.sender == p.confirmer, "Toman: not a party");
        require(p.state == State.Sent, "Toman: wrong state");
        require(reason >= 1 && reason <= 4, "Toman: reason");
        _useEvidence(evidenceHash);
        if (evidenceHash != 0) emit Evidence(id, partId, msg.sender, evidenceHash);
        _openDispute(id, partId, p, reason);
    }

    /// @notice Either side adds evidence in the first {EVIDENCE_WINDOW} of a dispute.
    function addEvidence(uint256 id, uint256 partId, bytes32 evidenceHash) external nonReentrant {
        Part storage p = _part(id, partId);
        require(msg.sender == p.payer || msg.sender == p.confirmer, "Toman: not a party");
        require(p.state == State.Disputed && block.timestamp < p.disputedAt + EVIDENCE_WINDOW, "Toman: too late");
        require(evidenceHash != 0, "Toman: no evidence");
        _useEvidence(evidenceHash);
        emit Evidence(id, partId, msg.sender, evidenceHash);
    }

    /// @notice Each side may refuse one of the drawn judges, once, in the
    /// {EVIDENCE_WINDOW}. Another is drawn in its place if one is eligible.
    function refuseJudge(uint256 id, uint256 partId, address name) external nonReentrant {
        Part storage p = _part(id, partId);
        require(p.state == State.Disputed && block.timestamp < p.disputedAt + EVIDENCE_WINDOW, "Toman: too late");
        require(name != address(0) && (name == p.judge1 || name == p.judge2), "Toman: not a judge");
        if (msg.sender == p.payer) {
            require(p.refusedByPayer == address(0), "Toman: already refused");
            p.refusedByPayer = name;
        } else {
            require(msg.sender == p.confirmer, "Toman: not a party");
            require(p.refusedByConfirmer == address(0), "Toman: already refused");
            p.refusedByConfirmer = name;
        }
        address next = _draw(id, partId, p, keccak256(abi.encode(block.prevrandao, id, partId, name)));
        if (name == p.judge1) {
            if (next != address(0)) {
                p.judge1 = next;
            } else {
                (p.judge1, p.judge2) = (p.judge2, address(0));
            }
        } else {
            p.judge2 = next;
        }
        emit JudgeRefused(id, partId, msg.sender, name, next);
        if (p.judge1 == address(0)) _move(id, partId, p, State.Undecided, 0);
    }

    /// @notice The judge whose turn it is divides the part: `toPayee` to the
    /// payee, the rest to the owner. Final, and carried out at once.
    function decide(uint256 id, uint256 partId, uint256 toPayee, bytes32 reasonHash) external nonReentrant {
        Part storage p = _part(id, partId);
        require(p.state == State.Disputed, "Toman: wrong state");
        require(toPayee <= p.amount, "Toman: more than the part");
        require(msg.sender == judgeNow(id, partId), "Toman: not the judge");
        Deal storage d = _deals[id];
        require(_mayJudge(msg.sender, d, p), "Toman: judge not eligible");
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
        Part storage p = _part(id, partId);
        require(p.state == State.Disputed || p.state == State.Undecided, "Toman: wrong state");
        require(toPayee <= p.amount, "Toman: more than the part");
        bytes32 digest = splitDigest(id, partId, toPayee);
        require(_signed(p.payer, digest, payerSig) && _signed(p.confirmer, digest, confirmerSig), "Toman: not signed by both");
        _close(id, partId, _deals[id], p, toPayee);
    }

    // --------------------------------------------------------------- timeouts

    /// @notice When {settle} may next act on a part (0 = never).
    function dueAt(uint256 id, uint256 partId) public view returns (uint256) {
        if (partId >= _parts[id].length) return 0;
        Part storage p = _parts[id][partId];
        State st = p.state;
        if (st == State.Waiting) return _deals[id].payBy;
        if (st == State.Sent) return p.since + CONFIRM_WINDOW;
        if (st == State.Disputed) return p.disputedAt + EVIDENCE_WINDOW + JUDGE_WINDOW * (p.judge2 != address(0) ? 2 : 1);
        return 0;
    }

    /// @notice Apply what time means. Anyone, once {dueAt} has passed:
    ///   Waiting past the deal's time  -> back to the owner
    ///   Sent 48 hours, unconfirmed     -> disputed (never released)
    ///   Disputed, judges silent        -> Undecided
    function settle(uint256 id, uint256 partId) external nonReentrant {
        uint256 due = dueAt(id, partId);
        require(due != 0 && block.timestamp >= due, "Toman: not due");
        Part storage p = _parts[id][partId];
        State st = p.state;
        if (st == State.Waiting) _giveBack(id, partId, _deals[id], p);
        else if (st == State.Sent) _openDispute(id, partId, p, 0);
        else _move(id, partId, p, State.Undecided, 0);
    }

    // ----------------------------------------------------------------- judges

    /// @notice A certified sarraf agrees (or stops agreeing) to judge.
    /// Stopping does not take it off disputes it was already drawn for.
    function setJudging(bool on) external nonReentrant {
        uint256 idx = _poolIndex[msg.sender];
        if (on) {
            require(idx == 0, "Toman: already judging");
            require(_active(msg.sender), "Toman: not certified");
            require(_judgePool.length < MAX_JUDGE_POOL, "Toman: judge pool full");
            _judgePool.push(msg.sender);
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

    function judgePool() external view returns (address[] memory) {
        return _judgePool;
    }

    function isJudging(address sarraf) external view returns (bool) {
        return _poolIndex[sarraf] != 0;
    }

    /// @notice Who may decide the part now (zero: nobody).
    function judgeNow(uint256 id, uint256 partId) public view returns (address) {
        if (partId >= _parts[id].length) return address(0);
        Part storage p = _parts[id][partId];
        if (p.state != State.Disputed) return address(0);
        uint256 start = p.disputedAt + EVIDENCE_WINDOW;
        if (block.timestamp < start) return address(0);
        if (block.timestamp < start + JUDGE_WINDOW) return p.judge1;
        if (block.timestamp < start + 2 * JUDGE_WINDOW) return p.judge2;
        return address(0);
    }

    // ------------------------------------------------------------ sponsorship

    /// @notice For the paymaster's {StepRouter}: the sarraf that pays when
    /// `who`, a party of the part, may take the deadline-bound step `selector`
    /// now (the deal's sarraf; the paymaster falls back to the maintainer);
    /// zero otherwise. Steps: markSent, dispute, addEvidence, refuseJudge, settle.
    /// The router keeps the tries budget.
    function partyStep(uint256 id, uint256 partId, address who, bytes4 selector) public view returns (address) {
        if (partId >= _parts[id].length || who == address(0)) return address(0);
        Part storage p = _parts[id][partId];
        Deal storage d = _deals[id];
        bool party = who == p.payer || who == p.confirmer;
        if (!party) return address(0);
        State st = p.state;
        bool ok;
        if (selector == this.markSent.selector) {
            ok = st == State.Waiting && who == p.payer && block.timestamp < d.payBy;
        } else if (selector == this.dispute.selector) {
            ok = st == State.Sent;
        } else if (selector == this.addEvidence.selector || selector == this.refuseJudge.selector) {
            ok = st == State.Disputed && block.timestamp < p.disputedAt + EVIDENCE_WINDOW;
        } else if (selector == this.settle.selector) {
            uint256 due = dueAt(id, partId);
            ok = due != 0 && block.timestamp >= due;
        }
        return ok ? d.sarraf : address(0);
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

    function dealOf(uint256 id) external view returns (Deal memory) {
        return _deals[id];
    }

    function partOf(uint256 id, uint256 partId) external view returns (Part memory) {
        return _parts[id][partId];
    }

    function partCount(uint256 id) external view returns (uint256) {
        return _parts[id].length;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Dovizir TomanEscrow"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    function splitDigest(uint256 id, uint256 partId, uint256 toPayee) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(SPLIT_TYPEHASH, id, partId, toPayee)))
        );
    }

    // -------------------------------------------------------------- internals

    function _part(uint256 id, uint256 partId) internal view returns (Part storage) {
        require(partId < _parts[id].length, "Toman: no such part");
        return _parts[id][partId];
    }

    function _waiting(uint256 id, uint256 partId) internal view returns (Part storage p) {
        p = _part(id, partId);
        require(p.state == State.Waiting, "Toman: wrong state");
    }

    function _move(uint256 id, uint256 partId, Part storage p, State st, bytes32 ref) internal {
        p.state = st;
        p.since = uint64(block.timestamp);
        emit PartStatus(id, partId, st, msg.sender, ref);
    }

    function _useEvidence(bytes32 h) internal {
        if (h == 0) return;
        require(!usedEvidence[h], "Toman: evidence already used");
        usedEvidence[h] = true;
    }

    function _giveBack(uint256 id, uint256 partId, Deal storage d, Part storage p) internal {
        State st = p.state;
        require(st != State.Confirmed && st != State.Closed && st != State.None, "Toman: wrong state");
        _close(id, partId, d, p, 0);
    }

    function _openDispute(uint256 id, uint256 partId, Part storage p, uint8 reason) internal {
        Deal storage d = _deals[id];
        d.open -= 1;
        p.disputedAt = uint64(block.timestamp);
        p.reason = reason;
        _move(id, partId, p, State.Disputed, 0);
        // At the moment it opens. A sequencer can influence prevrandao on an L2
        // (and the opener picks the block): each side's refusal is the check.
        bytes32 seed = keccak256(abi.encode(block.prevrandao, id, partId));
        p.judge1 = _draw(id, partId, p, seed);
        if (p.judge1 != address(0)) p.judge2 = _draw(id, partId, p, keccak256(abi.encode(seed, uint256(1))));
        emit Disputed(id, partId, msg.sender, reason, p.judge1, p.judge2);
        // Nobody can judge: straight to "both sides must agree".
        if (p.judge1 == address(0)) _move(id, partId, p, State.Undecided, 0);
        _release(id, d);
    }

    /// A judge from the pool: certified, not suspended, not the deal's sarraf,
    /// not the customer's own sarraf, not a party, not already drawn or refused
    /// for this part. Uniform over those that pass; zero if none.
    function _draw(uint256 id, uint256 partId, Part storage p, bytes32 seed) internal view returns (address) {
        Deal storage d = _deals[id];
        address[8] memory skip = [
            d.sarraf,
            members.sarrafOf(d.customer),
            d.owner,
            p.payer,
            p.confirmer,
            p.payee,
            p.judge1,
            p.judge2
        ];
        uint256 n = _judgePool.length;
        address[] memory cand = new address[](n);
        uint256 m;
        for (uint256 i; i < n; ++i) {
            address c = _judgePool[i];
            if (c == p.refusedByPayer || c == p.refusedByConfirmer) continue;
            bool skipped;
            for (uint256 k; k < 8; ++k) {
                if (c == skip[k]) {
                    skipped = true;
                    break;
                }
            }
            if (!skipped) cand[m++] = c;
        }
        // Certification is asked only of the one picked; a failing one is
        // dropped and another picked, so the result is uniform over those that pass.
        while (m > 0) {
            uint256 k = uint256(seed) % m;
            address c = cand[k];
            if (_active(c)) return c;
            cand[k] = cand[--m];
            seed = keccak256(abi.encode(seed));
        }
        return address(0);
    }

    function _mayJudge(address j, Deal storage d, Part storage p) internal view returns (bool) {
        return _active(j) && j != d.sarraf && j != members.sarrafOf(d.customer) && j != p.payer && j != p.confirmer
            && j != p.payee && j != d.owner;
    }

    function _removeJudge(address sarraf, uint256 idx) internal {
        uint256 last = _judgePool.length;
        if (idx != last) {
            address moved = _judgePool[last - 1];
            _judgePool[idx - 1] = moved;
            _poolIndex[moved] = idx;
        }
        _judgePool.pop();
        delete _poolIndex[sarraf];
    }

    /// Pay `toPayee` to the payee and the rest to the owner, now.
    function _close(uint256 id, uint256 partId, Deal storage d, Part storage p, uint256 toPayee) internal {
        State st = p.state;
        if (st == State.Waiting || st == State.Sent) d.open -= 1;
        uint256 amount = p.amount;
        p.toPayee = uint128(toPayee);
        _move(id, partId, p, State.Closed, 0);
        emit PartClosed(id, partId, toPayee, amount - toPayee);
        _pay(p.payee, d.trancheId, toPayee);
        _toOwner(d, amount - toPayee);
        _release(id, d);
    }

    function _toOwner(Deal storage d, uint256 amount) internal {
        if (amount == 0) return;
        if (d.fromFloat) {
            uint256 f = floatOf[d.owner][d.floatRep][d.trancheId] + amount;
            floatOf[d.owner][d.floatRep][d.trancheId] = f;
            emit FloatSet(d.owner, d.floatRep, d.trancheId, f);
        } else {
            _pay(d.owner, d.trancheId, amount);
        }
    }

    /// Once nothing is Waiting or Sent, pay every Confirmed part (one transfer per payee).
    function _release(uint256 id, Deal storage d) internal {
        if (d.open != 0 || d.confirmed == 0) return;
        d.confirmed = 0;
        Part[] storage ps = _parts[id];
        uint256 n = ps.length;
        address[] memory to = new address[](n);
        uint256[] memory sum = new uint256[](n);
        uint256 m;
        for (uint256 i; i < n; ++i) {
            Part storage p = ps[i];
            if (p.state != State.Confirmed) continue;
            p.toPayee = p.amount;
            _move(id, i, p, State.Closed, 0);
            emit PartClosed(id, i, p.amount, 0);
            uint256 k;
            while (k < m && to[k] != p.payee) ++k;
            if (k == m) to[m++] = p.payee;
            sum[k] += p.amount;
        }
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

    function _active(address sarraf) internal view returns (bool) {
        return sarrafs.isCertified(sarraf) && !sarrafs.isSuspended(sarraf);
    }

    function _requireActive(address sarraf) internal view {
        require(_active(sarraf), "Toman: sarraf not certified");
    }
}
