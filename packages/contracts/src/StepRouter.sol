// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IRoutedBuyerSteps {
    function takeBuyerStep(address who, bytes calldata callData) external returns (address judge);
}

interface ITomanSteps {
    function partyStep(uint256 id, uint256 partId, address who, bytes4 selector) external view returns (address);
}

/// @title StepRouter — one address for the paymaster's sponsored escrow steps
/// @notice The paymaster knows ONE escrow ({DovizirPaymaster.shopEscrow}, set
/// once). This router stands in that slot and sends each question to the
/// escrow the account is calling:
///  - {ShopEscrow}: forwarded unchanged; the shop escrow keeps its own budget.
///  - {TomanEscrow}: the escrow says whether the step is due and who pays;
///    the tries budget is kept here.
///  - anything else: zero (not a protected step).
/// It holds no money and makes no other calls.
contract StepRouter {
    /// Toman steps the caller's sarraf does not pay: tries per part and step,
    /// and per paying sarraf per day.
    uint256 public constant STEP_TRIES = 2;
    uint256 public constant STEPS_PER_DAY = 20;

    bytes4 internal constant EXECUTE = 0xb61d27f6;
    bytes4 internal constant EXECUTE_BATCH = 0x34fcd5be;

    // TomanEscrow steps and their exact call sizes.
    bytes4 internal constant MARK_SENT = bytes4(keccak256("markSent(uint256,uint256,bytes32,bytes32)"));
    bytes4 internal constant DISPUTE = bytes4(keccak256("dispute(uint256,uint256,uint8,bytes32)"));
    bytes4 internal constant ADD_EVIDENCE = bytes4(keccak256("addEvidence(uint256,uint256,bytes32)"));
    bytes4 internal constant REFUSE_JUDGE = bytes4(keccak256("refuseJudge(uint256,uint256,address)"));
    bytes4 internal constant SETTLE = bytes4(keccak256("settle(uint256,uint256)"));

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    address public immutable shopEscrow;
    address public immutable tomanEscrow;
    address private immutable _deployer;
    address public paymaster;

    mapping(bytes32 => uint256) public stepTries;
    mapping(address => mapping(uint256 => uint256)) public stepsOn;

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

    /// @notice The paymaster's question: is `who`'s `callData` a protected
    /// escrow step, still inside its budget, and which sarraf pays (zero: not one).
    function takeBuyerStep(address who, bytes calldata callData) external returns (address payer) {
        require(msg.sender == paymaster, "Router: not the paymaster");
        (address target, uint256 value, bytes memory data) = _singleCall(callData);
        if (target == shopEscrow) return IRoutedBuyerSteps(shopEscrow).takeBuyerStep(who, callData);
        if (target != tomanEscrow || value != 0) return address(0);
        (bytes4 step, uint256 id, uint256 partId) = _tomanStep(data);
        if (step == 0) return address(0);
        payer = ITomanSteps(tomanEscrow).partyStep(id, partId, who, step);
        if (payer == address(0)) return payer;
        bytes32 key = keccak256(abi.encode(id, partId, step));
        uint256 day = block.timestamp / 1 days;
        require(stepTries[key] < STEP_TRIES && stepsOn[payer][day] < STEPS_PER_DAY, "Toman: step budget");
        stepTries[key] += 1;
        stepsOn[payer][day] += 1;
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

    /// A fixed-size TomanEscrow step: its selector, deal and part; else zero.
    function _tomanStep(bytes memory data) internal pure returns (bytes4 step, uint256 id, uint256 partId) {
        if (data.length < 68) return (bytes4(0), 0, 0);
        step = bytes4(data);
        uint256 want;
        if (step == SETTLE) want = 68;
        else if (step == ADD_EVIDENCE || step == REFUSE_JUDGE) want = 100;
        else if (step == MARK_SENT || step == DISPUTE) want = 132;
        if (want == 0 || data.length != want) return (bytes4(0), 0, 0);
        assembly {
            id := mload(add(data, 36))
            partId := mload(add(data, 68))
        }
    }
}
