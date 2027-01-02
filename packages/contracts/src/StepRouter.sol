// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IRoutedBuyerSteps {
    function takeBuyerStep(address who, bytes calldata callData) external returns (address judge);
}

/// What the router reads back from the paymaster: whether a sarraf's tank
/// surely covers a step, or the maintainer may end up paying it.
interface IStepTanks {
    function spendable(address sarraf) external view returns (uint256);
    function maxCostPerOp() external view returns (uint256);
    function opsPerDay() external view returns (uint256);
}

import {TomanEscrow} from "./TomanEscrow.sol";

/// {SealedPay.stepOf}: which payment a call moves, whose tank should pay, and
/// whether the payer is no longer that sarraf's customer.
interface ISealedSteps {
    function stepOf(address who, bytes calldata data)
        external
        view
        returns (bytes32 key, address payer, address sarraf, bool former);
    function sarrafs() external view returns (address);
}

interface IStepMembers {
    /// The account's sarraf, or its last one.
    function lastSarrafOf(address account) external view returns (address);
    function everMemberOf(address account, address sarraf) external view returns (bool);
}

interface IStepSarrafs {
    /// Zero: never certified.
    function firstCertifiedAt(address sarraf) external view returns (uint64);
}

/// @title StepRouter — one address for the paymaster's sponsored escrow steps
/// @notice The paymaster knows ONE escrow ({DovizirPaymaster.shopEscrow}, set
/// once). This router stands in that slot and sends each question to the
/// escrow the account is calling:
///  - {ShopEscrow}: forwarded unchanged; the shop escrow keeps its own budget.
///  - {TomanEscrow}: a party's step that is due now (read from the escrow),
///    paid by the deal's sarraf (the paymaster falls back to the maintainer);
///    the budget is kept here, per account, so no one can spend another's;
///    while the sarraf's tank might not cover a step (the maintainer pays
///    then), those steps also share a daily budget per paying sarraf, so
///    the maintainer's balance cannot be drained through one sarraf's deals.
///    VISITORS, parties that are not and never were the paying sarraf's members,
///    have budgets of their own, so they can neither empty its tank nor use up
///    what its members have: {VISITOR_STEPS_PER_ACCOUNT} each a day, and
///    {VISITOR_STEPS_PER_SARRAF} a day for all who come from the same sarraf.
///    They must come from a sarraf that was certified at some time: any address
///    can open a sale, so accounts that cost nothing get nothing. The last
///    {VISITOR_TANK_OPS} ops of a tank, and what it holds back for account
///    security, are never theirs; then the maintainer pays, at most
///    {MAINTAINER_VISITOR_STEPS_PER_DAY} a day per paying sarraf.
///  - {SealedPay}: the server opening or returning a payment, or the payer
///    taking back one that is due; paid from the payer's own tank if that
///    covers it, else by the payer's sarraf, as an ordinary op (never from what
///    a tank holds back for account security). Budgets of its own:
///    {SEALED_TRIES} per payment and account, {SEALED_STEPS_PER_OP} × the
///    paymaster's daily ops per payer. For payers who are no longer customers
///    of the sarraf: {FORMER_STEPS_PER_DAY} each, {SEALED_PER_SARRAF} together.
///    For its customers there is no limit per sarraf while its tank covers the
///    step. What no tank covers the maintainer pays: for customers
///    {SEALED_PER_SARRAF} a day per sarraf, for former ones out of theirs, and
///    {MAINTAINER_SEALED_PER_DAY} in all. Sarrafs that were never certified
///    share one such daily budget ({NEW_SARRAFS}).
///  - anything else: zero (not a protected step).
/// It holds no money and makes no other calls.
contract StepRouter {
    /// Toman steps the caller's sarraf does not pay: tries per account, part
    /// and step, and per account and paying sarraf per day.
    uint256 public constant STEP_TRIES = 2;
    uint256 public constant STEPS_PER_DAY = 10;
    /// Toman steps a day, per paying sarraf, whose tank may not cover them
    /// (the maintainer pays): as {DovizirPaymaster.SECURITY_OPS_PER_DAY} and
    /// {ShopEscrow.BUYER_STEPS_PER_DAY}.
    uint256 public constant MAINTAINER_STEPS_PER_DAY = 20;
    /// Toman steps of visitors (no limit per part) at one paying sarraf, per day: of one account, of
    /// all accounts whose own sarraf is the same one, and of all of them
    /// together when the maintainer pays.
    uint256 public constant VISITOR_STEPS_PER_ACCOUNT = 5;
    uint256 public constant VISITOR_STEPS_PER_SARRAF = 20;
    uint256 public constant MAINTAINER_VISITOR_STEPS_PER_DAY = 10;
    /// A visitor's step is paid from the tank only while it can cover this many
    /// of the largest ops: what is below is for the sarraf's own members.
    uint256 public constant VISITOR_TANK_OPS = 10;
    /// Sealed payments: sponsored tries per payment and account; steps per
    /// payer and day, as a multiple of the ops the paymaster gives one account;
    /// steps a day of a payer who has left, whoever takes them; steps a day per
    /// sarraf, for former customers and (counted apart) for customers when the
    /// maintainer pays; and all the maintainer pays, over every sarraf.
    uint256 public constant SEALED_TRIES = 3;
    uint256 public constant SEALED_STEPS_PER_OP = 2;
    uint256 public constant FORMER_STEPS_PER_DAY = 3;
    uint256 public constant SEALED_PER_SARRAF = 20;
    uint256 public constant MAINTAINER_SEALED_PER_DAY = 200;
    /// Whose daily budget sarrafs that were never certified share, all
    /// together, when the maintainer pays. Becoming one costs almost nothing.
    address public constant NEW_SARRAFS = address(1);

    bytes4 internal constant EXECUTE = 0xb61d27f6;
    bytes4 internal constant EXECUTE_BATCH = 0x34fcd5be;

    // TomanEscrow steps and their exact call sizes.
    bytes4 internal constant MARK_SENT = bytes4(keccak256("markSent(uint256,uint256,bytes32,bytes32)"));
    bytes4 internal constant MARK_SENT_MANY = bytes4(keccak256("markSentMany(uint256,uint256[],bytes32,bytes32)"));
    bytes4 internal constant DISPUTE = bytes4(keccak256("dispute(uint256,uint256,uint8,bytes32)"));
    bytes4 internal constant ADD_EVIDENCE = bytes4(keccak256("addEvidence(uint256,uint256,bytes32)"));
    bytes4 internal constant REFUSE_JUDGE = bytes4(keccak256("refuseJudge(uint256,uint256,address)"));
    bytes4 internal constant DRAW_JUDGES = bytes4(keccak256("drawJudges(uint256,uint256)"));
    bytes4 internal constant PAY_OUT = bytes4(keccak256("payOut(uint256)"));

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    address public immutable shopEscrow;
    address public immutable tomanEscrow;
    address private immutable _deployer;
    address public paymaster;
    /// Set once; zero = no sealed payments.
    address public sealedPay;

    mapping(bytes32 => uint256) public stepTries;
    /// paying sarraf => account => day => steps.
    mapping(address => mapping(address => mapping(uint256 => uint256))) public stepsOn;
    /// paying sarraf => day => toman steps taken while its tank might not cover one.
    mapping(address => mapping(uint256 => uint256)) public maintainerStepsOn;
    /// paying sarraf => the visitors' own sarraf => day => their toman steps.
    mapping(address => mapping(address => mapping(uint256 => uint256))) public visitorStepsOn;
    /// paying sarraf => day => visitors' toman steps that the maintainer pays.
    mapping(address => mapping(uint256 => uint256)) public maintainerVisitorStepsOn;
    /// payer => day => sealed steps.
    mapping(address => mapping(uint256 => uint256)) public sealedStepsOn;
    /// payer => day => sealed steps since it left its sarraf.
    mapping(address => mapping(uint256 => uint256)) public formerStepsOn;
    /// sarraf => day => sealed steps for payers who are no longer its customers.
    mapping(address => mapping(uint256 => uint256)) public formerSealedOn;
    /// sarraf => day => sealed steps of its customers that the maintainer pays;
    /// day => all sealed steps the maintainer pays.
    mapping(address => mapping(uint256 => uint256)) public uncoveredSealedOn;
    mapping(uint256 => uint256) public maintainerSealedOn;

    constructor(address shopEscrow_, address tomanEscrow_) {
        require(shopEscrow_ != address(0) && tomanEscrow_ != address(0), "Router: zero address");
        shopEscrow = shopEscrow_;
        tomanEscrow = tomanEscrow_;
        _deployer = msg.sender;
    }

    /// One-time wiring by the deployer.
    function initPaymaster(address paymaster_) external {
        require(msg.sender == _deployer && paymaster == address(0) && paymaster_ != address(0), "Router: not allowed");
        paymaster = paymaster_;
    }

    /// One-time wiring by the deployer.
    function initSealedPay(address sealedPay_) external {
        require(msg.sender == _deployer && sealedPay == address(0) && sealedPay_ != address(0), "Router: not allowed");
        sealedPay = sealedPay_;
    }

    /// @notice The paymaster's question: is `who`'s `callData` a protected
    /// escrow step, still inside its budget, and which sarraf pays (zero: not one).
    function takeBuyerStep(address who, bytes calldata callData) external returns (address payer) {
        require(msg.sender == paymaster, "Router: not the paymaster");
        (address target, uint256 value, bytes memory data) = _singleCall(callData);
        if (target == shopEscrow) return IRoutedBuyerSteps(shopEscrow).takeBuyerStep(who, callData);
        if (target != address(0) && target == sealedPay && value == 0) return _sealedStep(who, data);
        if (target != tomanEscrow || value != 0) return address(0);
        (bytes4 step, uint256 id, uint256[] memory partIds) = _tomanStep(data);
        if (step == 0) return address(0);
        // Every part must be due before any try is counted.
        for (uint256 i; i < partIds.length; ++i) {
            payer = partyStep(id, partIds[i], who, step);
            if (payer == address(0)) return payer;
        }
        address home = _visitorsSarraf(who, payer);
        // A visitor from nowhere, or from a sarraf nobody ever certified.
        if (
            home != address(0)
                && IStepSarrafs(address(TomanEscrow(tomanEscrow).sarrafs())).firstCertifiedAt(home) == 0
        ) return address(0);
        // Not for visitors: their few steps a day are the tighter limit, and
        // another first write may not fit an op's verification gas.
        if (home == address(0)) {
            for (uint256 i; i < partIds.length; ++i) {
                bytes32 key = keccak256(abi.encode(id, partIds[i], step, who));
                require(stepTries[key] < STEP_TRIES, "Toman: step budget");
                stepTries[key] += 1;
            }
        }
        uint256 day = block.timestamp / 1 days;
        require(
            stepsOn[payer][who][day] < (home == address(0) ? STEPS_PER_DAY : VISITOR_STEPS_PER_ACCOUNT),
            "Toman: step budget"
        );
        stepsOn[payer][who][day] += 1;
        // Below the largest op's cost the paymaster may fall back to what the
        // tank holds back for account security, or to the maintainer's
        // balance. Those steps are counted per sarraf too.
        IStepTanks pm = IStepTanks(paymaster);
        uint256 most = pm.maxCostPerOp();
        if (home != address(0)) {
            require(visitorStepsOn[payer][home][day] < VISITOR_STEPS_PER_SARRAF, "Toman: visitor budget");
            visitorStepsOn[payer][home][day] += 1;
            if (pm.spendable(payer) >= VISITOR_TANK_OPS * most) return payer;
            require(
                maintainerVisitorStepsOn[payer][day] < MAINTAINER_VISITOR_STEPS_PER_DAY, "Toman: visitor budget"
            );
            maintainerVisitorStepsOn[payer][day] += 1;
            return address(this); // it has no tank: the maintainer pays
        }
        if (pm.spendable(payer) < most) {
            require(maintainerStepsOn[payer][day] < MAINTAINER_STEPS_PER_DAY, "Toman: maintainer budget");
            maintainerStepsOn[payer][day] += 1;
        }
    }

    /// Zero for the paying sarraf itself and everybody who is, or ever was, its
    /// member (only it can make somebody one). For others, the visitors: their
    /// own sarraf, or their last one, or {NEW_SARRAFS} if they never had any.
    function _visitorsSarraf(address who, address payer) internal view returns (address home) {
        IStepMembers m = IStepMembers(address(TomanEscrow(tomanEscrow).members()));
        if (who == payer || m.everMemberOf(who, payer)) return address(0);
        home = m.lastSarrafOf(who);
        if (home == address(0)) home = NEW_SARRAFS;
    }

    /// A sealed payment's step, inside its budgets: whose tank pays, or this
    /// router (it has no tank) for the maintainer. Zero = not one.
    function _sealedStep(address who, bytes memory data) internal returns (address) {
        (bytes32 key, address payer, address sarraf, bool former) = ISealedSteps(sealedPay).stepOf(who, data);
        if (payer == address(0)) return address(0);
        IStepTanks pm = IStepTanks(paymaster);
        // `spendable`, not the whole tank: what is held back for account
        // security is not for this. A tank of the payer's own comes first: then
        // it does not matter whose customer the payer is.
        uint256 most = pm.maxCostPerOp();
        bool covered = pm.spendable(payer) >= most;
        if (covered) (sarraf, former) = (payer, false);
        else if (sarraf == address(0)) return address(0);
        else covered = pm.spendable(sarraf) >= most;

        uint256 day = block.timestamp / 1 days;
        key = keccak256(abi.encode(key, who));
        require(stepTries[key] < SEALED_TRIES, "Sealed: step budget");
        stepTries[key] += 1;
        require(sealedStepsOn[payer][day] < SEALED_STEPS_PER_OP * pm.opsPerDay(), "Sealed: day budget");
        sealedStepsOn[payer][day] += 1;
        address budget = covered || IStepSarrafs(ISealedSteps(sealedPay).sarrafs()).firstCertifiedAt(sarraf) != 0
            ? sarraf
            : NEW_SARRAFS;
        if (former) {
            require(formerStepsOn[payer][day] < FORMER_STEPS_PER_DAY, "Sealed: former customer budget");
            formerStepsOn[payer][day] += 1;
            require(formerSealedOn[budget][day] < SEALED_PER_SARRAF, "Sealed: sarraf budget");
            formerSealedOn[budget][day] += 1;
        }
        if (covered) return sarraf;
        if (!former) {
            require(uncoveredSealedOn[budget][day] < SEALED_PER_SARRAF, "Sealed: maintainer budget");
            uncoveredSealedOn[budget][day] += 1;
        }
        require(maintainerSealedOn[day] < MAINTAINER_SEALED_PER_DAY, "Sealed: maintainer budget");
        maintainerSealedOn[day] += 1;
        return address(this);
    }

    /// The one call of an account's `execute`, or of a one-call `executeBatch`.
    function _singleCall(bytes calldata callData) internal pure returns (address target, uint256 value, bytes memory data) {
        if (callData.length < 4) return (address(0), 0, data);
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            (target, value, data) = abi.decode(callData[4:], (address, uint256, bytes));
        } else if (sel == EXECUTE_BATCH) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            if (calls.length != 1) return (address(0), 0, data);
            (target, value, data) = (calls[0].target, calls[0].value, calls[0].data);
        }
    }

    /// A TomanEscrow step of exactly the size of its arguments: its selector,
    /// deal and part; else zero. markSentMany is MARK_SENT for each of its parts.
    function _tomanStep(bytes memory data) internal pure returns (bytes4 step, uint256 id, uint256[] memory partIds) {
        if (data.length < 36) return (bytes4(0), 0, partIds);
        step = bytes4(data);
        uint256 want;
        if (step == PAY_OUT) want = 36;
        else if (step == DRAW_JUDGES) want = 68;
        else if (step == ADD_EVIDENCE || step == REFUSE_JUDGE) want = 100;
        else if (step == MARK_SENT || step == DISPUTE) want = 132;
        else if (step == MARK_SENT_MANY && data.length > 164) {
            // The list is the call's tail: its offset is 128, its length at 132.
            uint256 offset;
            assembly {
                offset := mload(add(data, 68))
                partIds := add(data, 164)
            }
            if (offset == 128 && partIds.length == data.length / 32 - 5) want = 164 + 32 * partIds.length;
        }
        if (want == 0 || data.length != want) return (bytes4(0), 0, partIds);
        assembly {
            id := mload(add(data, 36))
        }
        if (step == MARK_SENT_MANY) return (MARK_SENT, id, partIds);
        partIds = new uint256[](1);
        if (want > 36) {
            assembly {
                mstore(add(partIds, 32), mload(add(data, 68)))
            }
        }
    }

    /// @notice The sarraf that pays when `who`, a party of the part, may take
    /// the deadline-bound TomanEscrow step `step` now (the deal's sarraf);
    /// zero otherwise. markSent, dispute, addEvidence, refuseJudge and
    /// drawJudges by the part's payer or confirmer, dispute by the hawala's
    /// owner too; payOut by the customer.
    function partyStep(uint256 id, uint256 partId, address who, bytes4 step) public view returns (address) {
        TomanEscrow t = TomanEscrow(tomanEscrow);
        if (who == address(0) || partId >= t.partCount(id)) return address(0);
        TomanEscrow.Deal memory d = t.dealOf(id);
        if (step == PAY_OUT) return who == d.customer && d.open == 0 && d.confirmed != 0 ? d.sarraf : address(0);
        TomanEscrow.Part memory p = t.partOf(id, partId);
        if (who != p.payer && who != p.confirmer && !(step == DISPUTE && who == d.owner)) return address(0);
        TomanEscrow.State st = p.state;
        bool evidence = block.timestamp < p.disputedAt + t.EVIDENCE_WINDOW();
        bool ok;
        if (step == MARK_SENT) ok = st == TomanEscrow.State.Waiting && who == p.payer && block.timestamp < d.payBy;
        // Also once silence counted as receipt, until the part is paid out.
        else if (step == DISPUTE) ok = st == TomanEscrow.State.Sent || (st == TomanEscrow.State.Confirmed && p.silenceReleases);
        else if (step == ADD_EVIDENCE) ok = evidence && (st == TomanEscrow.State.Disputed || st == TomanEscrow.State.Undecided);
        else if (step == REFUSE_JUDGE) ok = evidence && st == TomanEscrow.State.Disputed && p.drawBlock == 0;
        else if (step == DRAW_JUDGES) ok = st == TomanEscrow.State.Disputed && p.drawBlock != 0 && block.number > p.drawBlock;
        return ok ? d.sarraf : address(0);
    }
}
