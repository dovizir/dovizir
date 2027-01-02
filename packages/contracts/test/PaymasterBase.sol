// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {
    DovizirPaymaster,
    UserOperation,
    IEntryPointV06,
    IMembership,
    ICertification,
    IRecoveryRequests
} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {MockTankSwap} from "../script/mocks/MockTankSwap.sol";

/// The money side of EntryPoint v0.6 for a paymaster: deposits, and a bundle
/// that takes every prefund, validates all, then "executes" and settles each op,
/// keeping `gasUsed * price` — the real flow's accounting, without the EVM of
/// account execution (PaymasterForkTest runs the real one).
contract MockEntryPoint {
    mapping(address => uint256) public balanceOf;
    uint256 public collected;

    function depositTo(address account) external payable {
        balanceOf[account] += msg.value;
    }

    function addStake(uint32) external payable {}

    function withdrawTo(address payable to, uint256 amount) external {
        require(amount <= balanceOf[msg.sender], "Withdraw amount too large");
        balanceOf[msg.sender] -= amount;
        (bool ok,) = to.call{value: amount}("");
        require(ok, "failed to withdraw");
    }

    function prefund(UserOperation memory op) public pure returns (uint256) {
        return (op.callGasLimit + 3 * op.verificationGasLimit + op.preVerificationGas) * op.maxFeePerGas;
    }

    function validate(DovizirPaymaster pm, UserOperation calldata op)
        public
        returns (bytes memory context, uint256 validationData)
    {
        uint256 cost = prefund(op);
        balanceOf[address(pm)] -= cost;
        return pm.validatePaymasterUserOp(op, bytes32(0), cost);
    }

    /// `gasUsed` is what the op used before postOp; postOp's own gas is measured.
    function settle(DovizirPaymaster pm, uint8 mode, UserOperation calldata op, bytes calldata context, uint256 gasUsed)
        public
        returns (uint256 charged)
    {
        uint256 price = op.maxPriorityFeePerGas + block.basefee;
        if (op.maxFeePerGas < price) price = op.maxFeePerGas;
        uint256 before = gasleft();
        pm.postOp{gas: op.verificationGasLimit}(mode, context, gasUsed * price);
        charged = (gasUsed + before - gasleft()) * price;
        require(charged <= prefund(op), "AA51 prefund below actualGasCost");
        balanceOf[address(pm)] += prefund(op) - charged;
        collected += charged;
    }

    function bundle(DovizirPaymaster pm, UserOperation[] calldata ops, uint256 gasUsed) external {
        bytes[] memory contexts = new bytes[](ops.length);
        for (uint256 i; i < ops.length; ++i) {
            (contexts[i],) = this.validate(pm, ops[i]);
        }
        for (uint256 i; i < ops.length; ++i) {
            this.settle(pm, 0, ops[i], contexts[i], gasUsed);
        }
    }
}

/// A sarraf's desk as the paymaster sees it: an account that can sign the
/// token's authorization (ERC-1271) and receive CELO.
contract MockDesk {
    bool public signs = true;

    function setSigns(bool on) external {
        signs = on;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        return signs ? bytes4(0x1626ba7e) : bytes4(0);
    }

    receive() external payable {}
}

abstract contract PaymasterBase is ArmBase {
    DovizirPaymaster internal pm;
    RecoveryModule internal rec;
    MockEntryPoint internal ep;
    MockTankSwap internal swap;
    address internal maintainer = makeAddr("maintainer");
    address internal factory = makeAddr("cbFactory");
    address internal handles = makeAddr("handles");

    uint256 internal constant OPS = 3;
    uint256 internal constant SARRAF_OPS = 10;
    uint256 internal constant PRICE = 1 gwei; // base fee 1 gwei, tip 0
    uint256 internal constant VGL = 100_000;
    uint256 internal constant GAS_USED = 120_000;

    function setUp() public virtual override {
        super.setUp();
        vm.fee(PRICE);
        ep = new MockEntryPoint();
        rec = new RecoveryModule(registry, address(this), address(0));
        registry.initRecovery(address(rec));
        address[] memory targets = new address[](5);
        targets[0] = address(iou);
        targets[1] = address(pool);
        targets[2] = handles;
        targets[3] = address(rec);
        targets[4] = address(registry);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(address(ep)),
                owner: maintainer,
                accountFactory: factory,
                members: IMembership(address(registry)),
                sarrafs: ICertification(address(sarrafRegistry)),
                recovery: IRecoveryRequests(address(rec)),
                usdt: address(usdt),
                opsPerDay: OPS,
                sarrafOpsPerDay: SARRAF_OPS,
                maxCostPerOp: 0.01 ether,
                maxPreVerificationGas: 400_000,
                maxVerificationGasLimit: 1_500_000,
                maxCallGasLimit: 1_000_000,
                maxFeePerGas: 2 gwei,
                maxPriorityFeePerGas: 0.01 gwei
            }),
            targets
        );
        registry.initPaymaster(address(pm));
        swap = new MockTankSwap(usdt, address(pm));
        pm.initTopUpSwap(address(swap));
        swap.stock{value: 1_000 ether}(); // as the dev chains fill it
        vm.deal(address(this), 1_000 ether);
        pm.deposit{value: 1 ether}(); // the maintainer's balance
        _certify(sarrafA);
        _addMember(sarrafA, memberA1);
        pm.depositFor{value: 1 ether}(sarrafA);
    }

    function _op(address sender, bytes memory callData) internal view returns (UserOperation memory op) {
        op.sender = sender;
        op.callData = callData;
        op.callGasLimit = 100_000;
        op.verificationGasLimit = VGL;
        op.preVerificationGas = 50_000;
        op.maxFeePerGas = PRICE;
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(block.timestamp + 10 minutes));
    }

    function _exec(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(bytes4(0xb61d27f6), target, value, data);
    }

    function _exec(address target) internal pure returns (bytes memory) {
        return _exec(target, 0, "");
    }

    function _batch(DovizirPaymaster.Call[] memory calls) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(bytes4(0x34fcd5be), calls);
    }

    function _validate(UserOperation memory op) internal returns (bytes memory ctx, uint256 vd) {
        return ep.validate(pm, op);
    }

    /// From when the EntryPoint lets an op run that is validated now (0: at once).
    function _due(uint256 validationData) internal pure returns (uint256) {
        return validationData >> 208;
    }

    /// Validate and settle one op; returns what the EntryPoint took.
    function _run(UserOperation memory op) internal returns (uint256) {
        (bytes memory ctx,) = ep.validate(pm, op);
        return ep.settle(pm, 0, op, ctx, GAS_USED);
    }

    function _refused(UserOperation memory op, string memory why) internal {
        vm.expectRevert(bytes(why));
        ep.validate(pm, op);
    }

    /// Outside a bundle: every wei of tanks and fund is in the deposit.
    function _assertSolvent(address[] memory desks) internal view {
        uint256 owed = pm.maintainerFund();
        for (uint256 i; i < desks.length; ++i) {
            owed += pm.tankOf(desks[i]);
        }
        assertGe(ep.balanceOf(address(pm)), owed, "insolvent");
    }

    function _desks(address a) internal pure returns (address[] memory d) {
        d = new address[](1);
        d[0] = a;
    }

    /// A top-up op signed by a MockDesk (any signature it accepts).
    function _fuelOp(address desk, uint256 usdtAmount, uint256 minCelo, bytes32 nonce)
        internal
        view
        returns (UserOperation memory op)
    {
        op = _op(desk, _batch(new DovizirPaymaster.Call[](0)));
        op.verificationGasLimit = 600_000;
        op.paymasterAndData = abi.encodePacked(
            address(pm),
            abi.encode(
                DovizirPaymaster.Fuel({
                    usdtAmount: usdtAmount,
                    minCeloOut: minCelo,
                    validBefore: type(uint256).max,
                    nonce: nonce,
                    signature: hex"00"
                })
            )
        );
    }
}
