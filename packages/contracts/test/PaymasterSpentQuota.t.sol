// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

/// Audit 2027-01: a spent daily quota must not delay account security.
contract PaymasterSpentQuotaTest is PaymasterBase {
    function _removeKey() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(memberA1, 0, abi.encodeWithSelector(bytes4(0x89625b57), uint256(0), bytes(""))));
    }

    function _optOut() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(address(rec), 0, abi.encodeWithSignature("setRecoverer(address)", address(0))));
    }

    function _pay() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(address(iou)));
    }

    function _spendTheSarrafsDay() internal {
        // One more: the first op of a day only opens that day's count.
        for (uint256 i; i <= SARRAF_OPS; ++i) _run(_op(sarrafA, _exec(address(pool))));
        (, uint64 count,) = pm.sarrafUsageOf(sarrafA);
        assertEq(count, SARRAF_OPS);
    }

    function test_sarrafsQuotaSpent_keyRemovalAndOptOut_runAtOnce_fromItsTank() public {
        _spendTheSarrafsDay();
        uint256 tank = pm.tankOf(sarrafA);
        uint256 fund = pm.maintainerFund();
        (, uint256 vd) = _validate(_removeKey());
        assertEq(_due(vd), 0, "key removal at once");
        (, vd) = _validate(_optOut());
        assertEq(_due(vd), 0, "opt-out at once");
        assertLt(pm.tankOf(sarrafA), tank, "the sarraf pays");
        assertEq(pm.maintainerFund(), fund);
        (, vd) = _validate(_pay());
        assertGt(_due(vd), block.timestamp, "a payment still waits");
    }

    /// A thief with the phone can spend the member's own quota.
    function test_ownQuotaSpent_keyRemoval_runsAtOnce() public {
        for (uint256 i; i <= OPS; ++i) _run(_pay());
        (, uint64 count,) = pm.usageOf(memberA1);
        assertEq(count, OPS);
        (, uint256 vd) = _validate(_removeKey());
        assertEq(_due(vd), 0);
    }

    /// Bounded for good per account; after that the op waits for midnight as
    /// an ordinary one, it is not refused.
    function test_securityOpsUsedUp_fallsBackToTheOrdinaryPath() public {
        _spendTheSarrafsDay();
        for (uint256 i; i < pm.SECURITY_OPS_PER_ACCOUNT(); ++i) _run(_optOut());
        (, uint256 vd) = _validate(_removeKey());
        assertEq(_due(vd), (block.timestamp / 1 days + 1) * 1 days);
        assertEq(pm.securityOpsUsed(memberA1), pm.SECURITY_OPS_PER_ACCOUNT());
    }

    function test_quotaNotSpent_securityOpIsOrdinary() public {
        _run(_removeKey());
        assertEq(pm.securityOpsUsed(memberA1), 0);
    }

    function _newKey() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(memberA1, 0, abi.encodeWithSelector(bytes4(0x89625b57), uint256(0), bytes(""))));
    }

    /// A quota spent on an EARLIER day: one lifetime security op at most is
    /// used before the count is fresh again.
    function test_oldSpentQuota_usesAtMostOneLifetimeOp() public {
        for (uint256 i; i <= OPS; ++i) _run(_op(memberA1, _exec(address(iou))));
        vm.warp(block.timestamp + 30 days);
        for (uint256 i; i < OPS; ++i) _run(_newKey());
        assertLe(pm.securityOpsUsed(memberA1), 1);
    }

    /// And an op too large for the security path takes the ordinary one.
    function test_oldSpentQuota_largeSecurityOpIsNotRefused() public {
        for (uint256 i; i <= OPS; ++i) _run(_op(memberA1, _exec(address(iou))));
        vm.warp(block.timestamp + 30 days);
        UserOperation memory op = _newKey();
        op.callGasLimit = 350_000;
        _validate(op);
    }
}
