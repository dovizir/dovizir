// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {DovizirPaymaster, UserOperation, IEntryPointV06, IMembership, ICertification, IRecoveryRequests} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";

interface IEntryPointFull {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
    function balanceOf(address) external view returns (uint256);
}

interface ICbFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
    function getAddress(bytes[] calldata owners, uint256 nonce) external view returns (address);
}

/// End to end on a mainnet fork (Celo in production): a brand-new Coinbase Smart Wallet with
/// ZERO ETH is deployed by its first UserOperation and switches recovery on — gas
/// paid by DovizirPaymaster through the real EntryPoint v0.6.
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-path 'test/*.fork.t.sol'
contract PaymasterForkTest is ArmBase {
    IEntryPointFull constant EP = IEntryPointFull(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    ICbFactory constant FACTORY = ICbFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    bool internal forked;
    RecoveryModule internal rec;
    DovizirPaymaster internal pm;
    address internal maintainer = makeAddr("maintainer");

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    function setUp() public override {
        string memory rpc = vm.envOr("FORK_RPC", vm.envOr("FORK_RPC_BASE", string("")));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("FORK_BLOCK", uint256(0)); // pin to dodge public-RPC tip glitches
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forked = true;
        super.setUp();
        rec = new RecoveryModule(registry, address(this), address(0));
        registry.initRecovery(address(rec));
        address[] memory targets = new address[](3);
        targets[0] = address(iou);
        targets[1] = address(pool);
        targets[2] = address(rec);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(address(EP)),
                owner: maintainer,
                accountFactory: address(FACTORY),
                members: IMembership(address(registry)),
                sarrafs: ICertification(address(sarrafRegistry)),
                recovery: IRecoveryRequests(address(rec)),
                usdt: address(usdt),
                opsPerDay: 30,
                sarrafOpsPerDay: 1_500,
                maxCostPerOp: 3 ether, // Celo prefund at 200 gwei is ~0.7 CELO
                maxPreVerificationGas: 400_000,
                maxVerificationGasLimit: 1_500_000,
                maxCallGasLimit: 1_000_000,
                maxFeePerGas: block.basefee * 5 + 0.5 gwei, // fits the forked chain (Base ~0.005 gwei, Celo 200 gwei)
                maxPriorityFeePerGas: 1 gwei
            }),
            targets
        );
        vm.deal(maintainer, 10 ether);
        vm.startPrank(maintainer);
        pm.deposit{value: 5 ether}();
        pm.addStake{value: 0.1 ether}(1 days);
        vm.stopPrank();
        _certify(sarrafA);
        vm.deal(address(this), 5 ether);
        pm.depositFor{value: 5 ether}(sarrafA); // the sarraf pays its members' gas
    }

    function _userOp(address sender, bytes memory initCode, bytes memory callData)
        internal
        view
        returns (UserOperation memory op)
    {
        op.sender = sender;
        op.nonce = 0;
        op.initCode = initCode;
        op.callData = callData;
        op.callGasLimit = 300_000;
        op.verificationGasLimit = 1_000_000;
        op.preVerificationGas = 60_000;
        op.maxPriorityFeePerGas = 0.001 gwei; // within the paymaster's fee caps
        op.maxFeePerGas = block.basefee + 0.001 gwei;
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(block.timestamp + 10 minutes));
    }

    function test_fork_zeroEthMember_firstOp_isSponsored() public {
        if (!forked) { vm.skip(true); return; }
        (address ownerEoa, uint256 ownerPk) = makeAddrAndKey("customer-device");
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(ownerEoa);
        address acct = FACTORY.getAddress(owners, 0);
        assertEq(acct.code.length, 0, "counterfactual");
        assertEq(acct.balance, 0, "holds no ETH");

        // The desk approves the counterfactual address — membership only, as in
        // production. (ArmBase._addMember also pranks AS the member to set
        // approvals, which would give the address history and make the
        // factory's CREATE2 collide.)
        vm.prank(sarrafA);
        registry.addMember(acct);

        bytes memory initCode =
            abi.encodePacked(address(FACTORY), abi.encodeCall(ICbFactory.createAccount, (owners, 0)));
        bytes memory inner = abi.encodeCall(RecoveryModule.setRecoverer, (sarrafA));
        bytes memory callData = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0, inner);
        UserOperation memory op = _userOp(acct, initCode, callData);

        bytes32 h = EP.getUserOpHash(op);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, h);
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, v)));

        uint256 depositBefore = EP.balanceOf(address(pm));
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        EP.handleOps(ops, payable(makeAddr("bundler")));

        assertGt(acct.code.length, 0, "account deployed by its first op");
        assertEq(rec.recovererOf(acct), sarrafA, "the sponsored call executed");
        assertEq(acct.balance, 0, "the customer never held or paid ETH");
        assertLt(EP.balanceOf(address(pm)), depositBefore, "the sarraf's tank paid the gas");
        (uint64 day,,) = pm.usageOf(acct);
        assertEq(day, vm.getBlockTimestamp() / 1 days, "postOp rolled the sender's budget day");
    }

    function test_fork_nonMember_isRefusedByTheRealEntryPoint() public {
        if (!forked) { vm.skip(true); return; }
        (address ownerEoa, uint256 ownerPk) = makeAddrAndKey("stranger-device");
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(ownerEoa);
        address acct = FACTORY.getAddress(owners, 0);
        bytes memory initCode =
            abi.encodePacked(address(FACTORY), abi.encodeCall(ICbFactory.createAccount, (owners, 0)));
        bytes memory callData = abi.encodeWithSelector(bytes4(0xb61d27f6), address(rec), 0, bytes(""));
        UserOperation memory op = _userOp(acct, initCode, callData);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, v)));
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        vm.expectRevert(); // FailedOp(0, "AA33 reverted: Paymaster: not a member")
        EP.handleOps(ops, payable(makeAddr("bundler")));
    }
}
