// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";

/// The member's sponsored recovery VETO, built exactly the way the app builds
/// it, must pass the production (Celo) paymaster's validation.
///
/// How the app builds it (apps/spa):
///   - v1c-recovery-banner.tsx: writeContract(RecoveryModule.cancel(account));
///   - embedded/connector.ts eth_sendTransaction: ONE call (the veto is never
///     batched with the recoverer opt-in), so viem's Coinbase Smart Account
///     encodes it as execute(recoveryModule, 0, cancel(account));
///   - the sdk sponsor.ts sponsoredGasFields: Alto's UNSPONSORED estimate
///     padded 15%, VGL + PAYMASTER_VALIDATION_OVERHEAD (90k); fees from
///     connector.ts fees() (2 x base fee + 0.001 gwei tip) clamped to the caps,
///     and maxFeePerGas lowered until the v0.6 prefund fits maxCostPerOp.
///
/// The estimate is the one measured for the veto on a Celo fork through
/// Alto 0.0.21 with a passkey owner (PR #84, ops/prod/measure-gas.mjs):
/// PVG 70,485 / VGL 123,834 / CGL 95,231. Padded, the CGL is 109,515, which
/// the former CANCEL_CALL_GAS = 100k refused ("Paymaster: gas over cap").
/// packages/sdk/test/sponsor.test.ts pins the same numbers on the JS side.
contract VetoAppShapeTest is Test {
    // Alto 0.0.21 estimate of the veto (Celo fork, passkey owner).
    uint256 constant EST_PVG = 70_485;
    uint256 constant EST_VGL = 123_834;
    uint256 constant EST_CGL = 95_231;
    // sdk sponsor.ts
    uint256 constant PAYMASTER_VALIDATION_OVERHEAD = 130_000;
    // connector.ts fees(): tip 0.001 gwei; Celo base fee 200 gwei (2026-12).
    uint256 constant TIP = 1_000_000;
    uint256 constant CELO_BASE_FEE = 200 gwei;
    bytes4 constant EXECUTE = 0xb61d27f6; // CoinbaseSmartWallet.execute

    DeployV1 internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal member = makeAddr("member-account");

    function setUp() public {
        vm.chainId(42220); // DeployV1's constructor picks the Celo paymaster caps
        vm.warp(1_800_000_000);
        usdt = new MockUsdt();
        dep = new DeployV1();
        v = dep.deploy(address(this), maintainer, address(usdt));
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        vm.deal(address(this), 10 ether);
        v.paymaster.deposit{value: 10 ether}(); // the veto is the maintainer's
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        vm.prank(sarraf);
        Business.evaluate(v.sarrafRegistry);
        assertTrue(v.sarrafRegistry.isCertified(sarraf), "certify");
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        vm.prank(member);
        v.recoveryModule.setRecoverer(sarraf);
        vm.prank(sarraf); // the (malicious) recovery the member must be able to veto
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
    }

    function _pad(uint256 g) internal pure returns (uint256) {
        return (g * 115) / 100; // sponsor.ts: 15% headroom on the estimate
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// sponsor.ts sponsoredGasFields, transcribed. Returns the op and the
    /// EntryPoint's maxCost for it (v0.6 with a paymaster: (CGL + 3 VGL + PVG) * maxFee).
    function _appVeto(address acct, uint256 estCgl) internal view returns (UserOperation memory op, uint256 maxCost) {
        DovizirPaymaster pm = v.paymaster;
        op.sender = acct;
        op.callData = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), uint256(0), abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        op.preVerificationGas = _pad(EST_PVG);
        op.verificationGasLimit = _pad(EST_VGL) + PAYMASTER_VALIDATION_OVERHEAD;
        op.callGasLimit = _pad(estCgl);
        uint256 tip = _min(TIP, pm.maxPriorityFeePerGas());
        uint256 maxFee = _min(2 * CELO_BASE_FEE + TIP, pm.maxFeePerGas());
        uint256 gas = op.callGasLimit + 3 * op.verificationGasLimit + op.preVerificationGas;
        maxFee = _min(maxFee, pm.maxCostPerOp() / gas);
        require(maxFee >= tip, "fee cap below tip");
        // sponsor.ts refuses (SponsorshipError) anything over the global caps
        require(
            op.preVerificationGas <= pm.maxPreVerificationGas() && op.verificationGasLimit <= pm.maxVerificationGasLimit()
                && op.callGasLimit <= pm.maxCallGasLimit(),
            "sponsor.ts would refuse"
        );
        op.maxFeePerGas = maxFee;
        op.maxPriorityFeePerGas = tip;
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(block.timestamp + 10 minutes));
        maxCost = gas * maxFee;
    }

    function _validate(UserOperation memory op, uint256 maxCost) internal returns (bytes memory ctx, uint256 vd) {
        vm.prank(v.entryPoint);
        (ctx, vd) = v.paymaster.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }

    /// THE regression: the app's veto, at the measured estimate, is sponsored
    /// on the veto path (context sarraf == 0: no membership, no quota).
    function test_appVeto_asTheAppBuildsIt_passesPaymasterValidation() public {
        (UserOperation memory op, uint256 maxCost) = _appVeto(member, EST_CGL);
        assertEq(op.callGasLimit, 109_515, "sponsor.ts padding of the measured CGL");
        assertGt(op.callGasLimit, 100_000, "the former 100k cap refused this op");
        assertLe(op.callGasLimit, v.paymaster.CANCEL_CALL_GAS(), "cap leaves room for the app's padding");
        (bytes memory ctx, uint256 vd) = _validate(op, maxCost);
        assertEq(vd >> 208, 0, "sponsored now, not deferred");
        DovizirPaymaster.Context memory c = abi.decode(ctx, (DovizirPaymaster.Context));
        assertEq(c.sender, member);
        assertEq(c.payer, address(0), "veto path: the maintainer pays");
    }

    /// The attack the veto exists for: the sarraf removes the member, then
    /// recovers it. The veto is still sponsored for the non-member.
    function test_appVeto_afterTheSarrafRemovedTheMember_stillPasses() public {
        vm.prank(sarraf);
        v.memberRegistry.removeMember(member);
        assertFalse(v.memberRegistry.isMember(member));
        (UserOperation memory op, uint256 maxCost) = _appVeto(member, EST_CGL);
        (, uint256 vd) = _validate(op, maxCost);
        assertEq(vd >> 208, 0);
    }

    /// Headroom: an Alto estimate up to ~35% above the measured one still fits
    /// once padded (gas schedules drift; a cold slot more must not brick it).
    function test_appVeto_estimateDrift_stillFits() public {
        uint256 worse = (EST_CGL * 135) / 100;
        (UserOperation memory op, uint256 maxCost) = _appVeto(member, worse);
        assertLe(op.callGasLimit, v.paymaster.CANCEL_CALL_GAS());
        (, uint256 vd) = _validate(op, maxCost);
        assertEq(vd >> 208, 0);
    }

    /// The cap is still a cap: one unit over is refused.
    function test_appVeto_overTheCap_refused() public {
        (UserOperation memory op, uint256 maxCost) = _appVeto(member, EST_CGL);
        op.callGasLimit = v.paymaster.CANCEL_CALL_GAS() + 1;
        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: gas over cap"));
        v.paymaster.validatePaymasterUserOp(op, bytes32(0), maxCost);
    }
}
