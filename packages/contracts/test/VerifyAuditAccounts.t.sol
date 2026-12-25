// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AuditAccountsUnitTest, AuditAccountsForkTest} from "./AuditAccounts2026.t.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";
import {MockSmartAccount} from "./RecoveryModule.t.sol";

/// Independent verification of PR #75 (audit 2026-12, accounts lens).
contract VerifyAuditAccountsUnitTest is AuditAccountsUnitTest {
    /// A2 follow-up: an opt-out must KILL the pending request, not just pause
    /// it. Before: setRecoverer(0) then setRecoverer(sarraf) again (the app
    /// re-batches setRecoverer(joined sarraf) into the next write whenever
    /// recovererOf != the invite's sarraf) re-armed the stale request, which
    /// was already past its readyAt: an immediate takeover, no fresh 72h, no
    /// fresh RecoveryInitiated event to notify on.
    function test_V_A2_reOptIn_doesNotRearmStaleRequest() public {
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
        vm.warp(block.timestamp + rec.DELAY() + 30 days);
        vm.prank(address(acct));
        rec.setRecoverer(sarrafA); // re-opt-in, e.g. the app's auto batch
        vm.expectRevert(bytes("Recovery: no request"));
        rec.execute(address(acct));
        assertTrue(acct.isOwnerPublicKey(bytes32(uint256(0xA1)), bytes32(uint256(0xA2))), "old key kept");
    }

    /// Re-confirming the same recoverer must not cancel a live request.
    function test_V_A2_sameRecoverer_keepsRequest() public {
        address acct = makeAddr("same");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.prank(sarrafA);
        rec.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        assertGt(rec.requestOf(acct).readyAt, 0);
    }

    /// A1 residual: re-initiation farms a fresh veto budget; the initiation
    /// cap bounds it at MAX_INITIATIONS_PER_DAY * CANCELS_PER_REQUEST per
    /// sarraf per day, with ONE account (no Sybils needed, none help).
    function test_V_A1_residual_reinitiationFarming_boundedPerSarrafDay() public {
        address acct = makeAddr("farm");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        uint256 total;
        for (uint256 d; d < 3; ++d) {
            uint256 sponsored;
            for (uint256 i; i < rec.MAX_INITIATIONS_PER_DAY() + 1; ++i) {
                vm.warp(block.timestamp + 1); // a new readyAt per request
                vm.prank(sarrafA);
                try rec.initiate(acct, bytes32(uint256(7)), bytes32(uint256(8))) {} catch {}
                for (uint256 k; k < 5; ++k) if (_sponsor(_cancelOp(acct))) ++sponsored;
            }
            assertEq(sponsored, rec.MAX_INITIATIONS_PER_DAY() * pm.CANCELS_PER_REQUEST(), "per sarraf-day");
            total += sponsored;
            vm.warp((block.timestamp / 1 days + 1) * 1 days);
        }
        emit log_named_uint("veto ops sponsored over 3 days, one sarraf", total);
    }

    /// The victim's veto cannot be pre-spent: a sarraf withdraw + re-initiate
    /// (same block included) leaves the victim a full budget for what is live.
    function test_V_A1_victimAlwaysHasAVeto() public {
        address acct = makeAddr("victim2");
        vm.prank(sarrafA);
        registry.addMember(acct);
        vm.prank(acct);
        rec.setRecoverer(sarrafA);
        vm.startPrank(sarrafA);
        rec.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2)));
        rec.cancel(acct);
        rec.initiate(acct, bytes32(uint256(3)), bytes32(uint256(4)));
        registry.removeMember(acct);
        vm.stopPrank();
        assertTrue(_sponsor(_cancelOp(acct)), "veto sponsored for a non-member");
        vm.prank(acct);
        rec.cancel(acct);
        assertEq(rec.requestOf(acct).readyAt, 0);
    }
}

/// A1 residual measured on Celo (real EntryPoint v0.6 + CB Smart Wallet v1.1).
contract VerifyAuditAccountsForkTest is AuditAccountsForkTest {
    function test_fork_V_A1_residualDrainPerSarrafDay() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (address eoa, uint256 pk) = makeAddrAndKey("farm-owner");
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(eoa);
        owners[1] = abi.encode(address(v.recoveryModule));
        address acct = FACTORY.createAccount(owners, 0);
        vm.prank(sarraf);
        v.memberRegistry.addMember(acct);
        vm.prank(acct);
        v.recoveryModule.setRecoverer(sarraf);
        bytes memory cd = abi.encodeWithSelector(
            EXECUTE, address(v.recoveryModule), 0, abi.encodeCall(RecoveryModule.cancel, (acct))
        );
        address payable beneficiary = payable(makeAddr("farm-bundler"));
        uint256 deposit0 = EP.balanceOf(address(v.paymaster));
        uint256 sponsored;
        uint256 nonce;
        vm.warp((block.timestamp / 1 days + 1) * 1 days + 1 hours); // one UTC day
        for (uint256 i; i < v.recoveryModule.MAX_INITIATIONS_PER_DAY() + 1; ++i) {
            vm.warp(block.timestamp + 60);
            vm.roll(block.number + 12);
            vm.prank(sarraf);
            try v.recoveryModule.initiate(acct, bytes32(uint256(1)), bytes32(uint256(2))) {} catch {}
            for (uint256 k; k < 4; ++k) {
                UserOperation[] memory ops = new UserOperation[](1);
                ops[0] = _op(acct, pk, nonce, cd, 12_000);
                vm.prank(eoa, eoa);
                try EP.handleOps(ops, beneficiary) {
                    ++sponsored;
                    ++nonce;
                } catch {}
            }
        }
        uint256 spent = deposit0 - EP.balanceOf(address(v.paymaster));
        emit log_named_uint("basefee (wei)", block.basefee);
        emit log_named_uint("veto ops sponsored in one day", sponsored);
        emit log_named_uint("paymaster spent per sarraf-day (wei)", spent);
        emit log_named_uint("self-bundler received per sarraf-day (wei)", beneficiary.balance);
        emit log_named_uint("per op (wei)", spent / (sponsored == 0 ? 1 : sponsored));
        assertEq(sponsored, v.recoveryModule.MAX_INITIATIONS_PER_DAY() * v.paymaster.CANCELS_PER_REQUEST());
    }
}
