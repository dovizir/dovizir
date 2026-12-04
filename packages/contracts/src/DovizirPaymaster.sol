// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

/// ERC-4337 EntryPoint v0.6 types (Coinbase Smart Wallet v1.1 targets 0.6).
struct UserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    uint256 callGasLimit;
    uint256 verificationGasLimit;
    uint256 preVerificationGas;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    bytes paymasterAndData;
    bytes signature;
}

interface IEntryPointV06 {
    function depositTo(address account) external payable;
    function addStake(uint32 unstakeDelaySec) external payable;
    function unlockStake() external;
    function withdrawStake(address payable to) external;
    function withdrawTo(address payable to, uint256 amount) external;
    function balanceOf(address account) external view returns (uint256);
}

interface IMembership {
    function isMember(address account) external view returns (bool);
}

interface ICertification {
    function isCertified(address sarraf) external view returns (bool);
}

/// @title DovizirPaymaster — the maintainer sponsors every member's gas (v1)
/// @notice On-chain policy, no signing service. A UserOperation is sponsored
/// iff ALL of:
///   - sender is a Dovizir member or a certified sarraf;
///   - every call goes to a protocol contract or to the account itself
///     (owner management, e.g. adding a second device), with zero ETH value;
///     USDT is a target only for certified sarrafs (topping up backing);
///   - initCode (first use) deploys through the Coinbase Smart Wallet factory;
///   - maxCost is under the per-op ceiling.
/// Abuse limit: OPS_PER_DAY per sender, counted in postOp. Validation never
/// reads the clock (ERC-7562 bans TIMESTAMP there): an exhausted sender's op is
/// returned as "valid after next midnight" and the bundler simply holds it.
/// Must be staked at the EntryPoint (it uses postOp context).
contract DovizirPaymaster {
    // Coinbase Smart Wallet entry points.
    bytes4 internal constant EXECUTE = 0xb61d27f6; // execute(address,uint256,bytes)
    bytes4 internal constant EXECUTE_BATCH = 0x34fcd5be; // executeBatch((address,uint256,bytes)[])

    IEntryPointV06 public immutable entryPoint;
    address public immutable owner; // the maintainer
    address public immutable accountFactory;
    IMembership public immutable members;
    ICertification public immutable sarrafs;
    address public immutable usdt;
    uint256 public immutable opsPerDay;
    uint256 public immutable maxCostPerOp;

    /// Protocol contracts a member's calls may target.
    mapping(address => bool) public isTarget;

    struct Usage {
        uint64 day;
        uint64 count;
    }
    mapping(address => Usage) public usageOf;

    event Sponsored(address indexed sender, uint64 day, uint64 count, uint256 actualGasCost);

    constructor(
        IEntryPointV06 entryPoint_,
        address owner_,
        address accountFactory_,
        IMembership members_,
        ICertification sarrafs_,
        address usdt_,
        address[] memory targets,
        uint256 opsPerDay_,
        uint256 maxCostPerOp_
    ) {
        require(
            address(entryPoint_) != address(0) && owner_ != address(0) && accountFactory_ != address(0)
                && address(members_) != address(0) && address(sarrafs_) != address(0),
            "Paymaster: zero address"
        );
        entryPoint = entryPoint_;
        owner = owner_;
        accountFactory = accountFactory_;
        members = members_;
        sarrafs = sarrafs_;
        usdt = usdt_;
        opsPerDay = opsPerDay_;
        maxCostPerOp = maxCostPerOp_;
        for (uint256 i; i < targets.length; ++i) {
            require(targets[i] != address(0) && targets[i] != usdt_, "Paymaster: bad target");
            isTarget[targets[i]] = true;
        }
    }

    // ------------------------------------------------------- EntryPoint hooks

    function validatePaymasterUserOp(UserOperation calldata op, bytes32, uint256 maxCost)
        external
        view
        returns (bytes memory context, uint256 validationData)
    {
        require(msg.sender == address(entryPoint), "Paymaster: not entrypoint");
        require(maxCost <= maxCostPerOp, "Paymaster: too expensive");

        bool certified = sarrafs.isCertified(op.sender);
        require(certified || members.isMember(op.sender), "Paymaster: not a member");

        if (op.initCode.length != 0) {
            require(op.initCode.length >= 20 && address(bytes20(op.initCode[0:20])) == accountFactory, "Paymaster: unknown factory");
        }
        _checkCalls(op.sender, op.callData, certified);

        Usage memory u = usageOf[op.sender];
        if (u.count >= opsPerDay) {
            // validAfter = start of the next day after the last counted one;
            // validUntil = 0 (no expiry). Layout (v0.6): aggregator | until | after.
            uint256 validAfter = (uint256(u.day) + 1) * 1 days;
            validationData = validAfter << 208;
        }
        context = abi.encode(op.sender);
    }

    /// Counts the op. Never reverts (a reverting postOp would charge the
    /// paymaster for a failed op anyway).
    function postOp(uint8, bytes calldata context, uint256 actualGasCost) external {
        require(msg.sender == address(entryPoint), "Paymaster: not entrypoint");
        address sender = abi.decode(context, (address));
        uint64 today = uint64(block.timestamp / 1 days);
        Usage memory u = usageOf[sender];
        if (u.day != today) u = Usage(today, 0);
        unchecked {
            u.count += 1;
        }
        usageOf[sender] = u;
        emit Sponsored(sender, u.day, u.count, actualGasCost);
    }

    // ----------------------------------------------------------- call policy

    function _checkCalls(address sender, bytes calldata callData, bool certified) internal view {
        require(callData.length >= 4, "Paymaster: no call");
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == EXECUTE) {
            (address target, uint256 value,) = abi.decode(callData[4:], (address, uint256, bytes));
            _checkCall(sender, target, value, certified);
        } else if (sel == EXECUTE_BATCH) {
            (Call[] memory calls) = abi.decode(callData[4:], (Call[]));
            require(calls.length > 0, "Paymaster: empty batch");
            for (uint256 i; i < calls.length; ++i) {
                _checkCall(sender, calls[i].target, calls[i].value, certified);
            }
        } else {
            revert("Paymaster: unsupported call");
        }
    }

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    function _checkCall(address sender, address target, uint256 value, bool certified) internal view {
        require(value == 0, "Paymaster: value transfer");
        bool ok = isTarget[target] || target == sender || (certified && target == usdt && usdt != address(0));
        require(ok, "Paymaster: target not allowed");
    }

    // --------------------------------------------------- maintainer: funding

    modifier onlyOwner() {
        require(msg.sender == owner, "Paymaster: not owner");
        _;
    }

    function deposit() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    function addStake(uint32 unstakeDelaySec) external payable onlyOwner {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    function unlockStake() external onlyOwner {
        entryPoint.unlockStake();
    }

    function withdrawStake(address payable to) external onlyOwner {
        entryPoint.withdrawStake(to);
    }

    function withdrawTo(address payable to, uint256 amount) external onlyOwner {
        entryPoint.withdrawTo(to, amount);
    }

    function getDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }
}
