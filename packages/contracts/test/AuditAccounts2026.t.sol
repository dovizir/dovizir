// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {ArmBase} from "./ArmBase.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {
    DovizirPaymaster,
    UserOperation,
    IEntryPointV06,
    IMembership,
    ICertification,
    IRecoveryRequests
} from "../src/DovizirPaymaster.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";

/// Regressions for the 2026-12-25 pre-mainnet audit (accounts lens).
///
/// A1  the recovery-veto exemption is a per-DAY budget on a request that can
///     stay pending forever: a sarraf parks requests on accounts it controls
///     (a cancel that runs out of call gas leaves the request in place) and
///     each one draws sponsored ops every day, outside every sarraf budget.
/// A2  execute ignored a withdrawn opt-in (setRecoverer(0) mid-delay).
/// A3  a KYC tier outlived the sponsorship that vouched for it.
contract AuditAccountsUnitTest is ArmBase {
    DovizirPaymaster internal pm;
    RecoveryModule internal rec;
    KycRegistry internal kyc;
    address internal ep = address(new MockEntryPoint());
    uint256 constant MAXCOST = 0.001 ether;

    function setUp() public override {
        super.setUp();
        rec = new RecoveryModule(registry, address(this), address(0));
        kyc = kycRegistry;
        address[] memory targets = new address[](1);
        targets[0] = address(rec);
        pm = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(ep),
                owner: makeAddr("maintainer"),
                accountFactory: makeAddr("cbFactory"),
                members: IMembership(address(registry)),
                sarrafs: ICertification(address(sarrafRegistry)),
                recovery: IRecoveryRequests(address(rec)),
                usdt: address(usdt),
                opsPerDay: 3,
                sarrafOpsPerDay: 10,
                maxCostPerOp: MAXCOST,
                maxPreVerificationGas: 400_000,
                maxVerificationGasLimit: 1_500_000,
                maxCallGasLimit: 1_000_000,
                maxFeePerGas: 0.5 gwei,
                maxPriorityFeePerGas: 0.01 gwei
            }),
            targets
        );
        _certify(sarrafA);
        _certify(sarrafB);
        vm.deal(address(this), 1 ether);
        pm.deposit{value: 1 ether}(); // the veto is the maintainer's
    }

    function _cancelOp(address acct) internal view returns (UserOperation memory op) {
        op.sender = acct;
        op.verificationGasLimit = 100_000;
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(block.timestamp + 10 minutes));
        op.callData = abi.encodeWithSelector(
            bytes4(0xb61d27f6), address(rec), 0, abi.encodeCall(RecoveryModule.cancel, (acct))
        );
    }

    /// validate + postOp, as the EntryPoint would; returns false if refused.
    /// A not-yet-due op reverts the whole bundle, reservation included.
    function _sponsor(UserOperation memory op) internal returns (bool) {
        uint256 snap = vm.snapshotState();
        vm.prank(ep);
        try pm.validatePaymasterUserOp(op, bytes32(0), MAXCOST) returns (bytes memory ctx, uint256 vd) {
            if (vd >> 208 > block.timestamp) {
                vm.revertToState(snap); // EntryPoint: AA32 not due
                return false;
            }
            vm.prank(ep);
            pm.postOp(0, ctx, 0);
            return true;
        } catch {
            return false;
        }
    }

    function _parkRequest(address acct) internal {
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        vm.prank(sarrafA);
        registry.removeMember(acct); // out of every quota, still vetoes for free
    }

    /// A1: one parked request must not be a perpetual free-gas line.
    function test_A1_parkedRequest_vetoBudgetIsPerRequest_notPerDay() public {
        address acct = makeAddr("parked");
        _parkRequest(acct);
        uint256 sponsored;
        for (uint256 d; d < 30; ++d) {
            for (uint256 i; i < 5; ++i) if (_sponsor(_cancelOp(acct))) ++sponsored;
            vm.warp(block.timestamp + 1 days);
        }
        // the cancels "failed" (op ran out of call gas): the request is still there
        assertGt(rec.requestOf(acct).readyAt, 0);
        assertEq(sponsored, pm.CANCELS_PER_REQUEST(), "veto sponsorship bounded per request");
    }

    /// A1: a re-initiated request is a new request: the victim's veto works again.
    function test_A1_reinitiatedRequest_getsAFreshVeto() public {
        address acct = makeAddr("victim");
        _parkRequest(acct);
        for (uint256 i; i < pm.CANCELS_PER_REQUEST(); ++i) assertTrue(_sponsor(_cancelOp(acct)));
        assertFalse(_sponsor(_cancelOp(acct)), "budget spent");
        vm.warp(block.timestamp + 1 hours);
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(9)), bytes32(uint256(10)));
        assertTrue(_sponsor(_cancelOp(acct)), "new request, new veto");
    }

    /// A1: requests (and so free vetoes) cannot be minted without bound.
    function test_A1_initiationsPerSarraf_rateLimited() public {
        uint256 max = rec.MAX_INITIATIONS_PER_DAY();
        for (uint256 i; i <= max; ++i) {
            address acct = address(uint160(0x10000 + i));
            vm.prank(sarrafA);
            registry.addMember(acct);
            vm.prank(acct);
            rec.setRecoverer(sarrafA);
            vm.prank(sarrafA);
            if (i == max) vm.expectRevert(bytes("Recovery: daily initiation limit"));
            rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8)));
        }
        vm.warp(block.timestamp + 1 days);
        vm.prank(sarrafA);
        rec.initiate(address(uint160(0x10000 + max)), bytes32(uint256(7)), bytes32(uint256(8)));
    }

    /// A2: the account withdrew its opt-in during the delay: no execution.
    function test_A2_execute_respectsWithdrawnOptIn() public {
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(bytes32(uint256(0xA1)), bytes32(uint256(0xA2)));
        owners[1] = abi.encode(address(rec));
        MockSmartAccount acct = new MockSmartAccount(owners);
        vm.prank(sarrafA);
        registry.addMember(address(acct));
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(address(acct), bytes32(uint256(0xB1)), bytes32(uint256(0xB2)));
        vm.prank(address(acct));
        rec.setRecoverer(address(0)); // "I no longer trust my sarraf"
        assertEq(rec.requestOf(address(acct)).readyAt, 0, "opt-out cancels the request");
        vm.warp(block.timestamp + rec.DELAY());
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
        assertTrue(acct.isOwnerPublicKey(bytes32(uint256(0xA1)), bytes32(uint256(0xA2))), "old key kept");
    }

    /// A3: a sarraf that expelled a member stays the voucher of record only
    /// while it sponsors them; whoever picks the member up gives its own level.
    function test_A3_kycTier_doesNotOutliveSponsorship() public {
        _addMember(sarrafA, memberA1);
        vm.prank(sarrafA);
        kyc.attest(memberA1, 2);
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        vm.prank(sarrafB);
        registry.addMember(memberA1); // any certified sarraf may pick them up
        assertEq(kyc.tierOf(memberA1), 1, "B's own level, not A's 2");
        (, address by,) = kyc.attestationOf(memberA1);
        assertEq(by, sarrafB);
    }
}

interface IEP {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
    function balanceOf(address) external view returns (uint256);
}

interface IFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

/// A1 end to end on Celo (real EntryPoint v0.6 + Coinbase Smart Wallet v1.1):
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-contract AuditAccountsFork
contract AuditAccountsForkTest is Test {
    IEP constant EP = IEP(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    IFactory constant FACTORY = IFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    bytes4 constant EXECUTE = 0xb61d27f6;

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    bool forked;
    DeployV1 dep;
    DeployV1.V1 v;
    MockUsdt usdt;
    address maintainer = makeAddr("maintainer");
    address sarraf = makeAddr("sarraf");

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, b);
        forked = true;
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.deal(maintainer, 1000 ether);
        vm.startPrank(maintainer);
        v.paymaster.deposit{value: 500 ether}();
        v.paymaster.addStake{value: 1 ether}(1 days);
        vm.stopPrank();
        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
    }

    function _op(address acct, uint256 pk, uint256 nonce, bytes memory callData, uint256 callGas)
        internal
        view
        returns (UserOperation memory op)
    {
        op.sender = acct;
        op.nonce = nonce;
        op.callData = callData;
        op.callGasLimit = callGas;
        op.verificationGasLimit = 150_000;
        op.preVerificationGas = dep.maxPreVerificationGas(); // charged in full
        op.maxFeePerGas = block.basefee + 1 gwei;
        op.maxPriorityFeePerGas = 1 gwei;
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    /// The sarraf parks a request on an account it controls; the "cancel"
    /// is starved of call gas so it reverts and the request stays pending.
    /// Before the fix: CANCELS_PER_DAY sponsored ops every day, forever.
    function test_fork_A1_parkedRequest_isNotAPerpetualGasLine() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (address eoa, uint256 pk) = makeAddrAndKey("sarraf-sybil-owner");
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(eoa);
        owners[1] = abi.encode(address(v.recoveryModule));
        address acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        vm.prank(sarraf);
        v.recoveryModule.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.prank(sarraf);
        v.memberRegistry.removeMember(acct);

        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        address payable beneficiary = payable(makeAddr("self-bundler"));
        uint256 deposit0 = EP.balanceOf(address(v.paymaster));
        uint256 sponsored;
        uint256 nonce;
        for (uint256 d; d < 10; ++d) {
            for (uint256 i; i < 3; ++i) {
                UserOperation[] memory ops = new UserOperation[](1);
                ops[0] = _op(acct, pk, nonce, cd, 12_000); // too little gas for cancel to land
                vm.prank(eoa, eoa);
                try EP.handleOps(ops, beneficiary) {
                    ++sponsored;
                    ++nonce;
                } catch {}
            }
            vm.warp(block.timestamp + 1 days);
            vm.roll(block.number + 86_400);
        }
        assertGt(v.recoveryModule.requestOf(acct).readyAt, 0, "request still parked");
        emit log_named_uint("sponsored ops", sponsored);
        emit log_named_uint("paymaster deposit spent (wei)", deposit0 - EP.balanceOf(address(v.paymaster)));
        emit log_named_uint("self-bundler received (wei)", beneficiary.balance);
        assertLe(sponsored, v.paymaster.CANCELS_PER_REQUEST(), "veto sponsorship bounded per request");
    }
}
