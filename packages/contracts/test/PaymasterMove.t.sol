// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";

/// Gas never stops a member moving to another sarraf, and moving back and forth
/// is rate limited for sponsorship.
contract PaymasterMoveTest is PaymasterBase {
    function _moveData() internal view returns (bytes memory) {
        return _exec(
            address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1)
        );
    }

    function _move(address who) internal view returns (UserOperation memory) {
        return _op(who, _moveData());
    }

    function _drainTank() internal {
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
    }

    function test_move_withATankThatPays_isAnOrdinaryOp() public {
        uint256 tank = pm.tankOf(sarrafA);
        uint256 fund = pm.maintainerFund();
        _run(_move(memberA1));
        _run(_move(memberA1)); // no cooldown
        assertLt(pm.tankOf(sarrafA), tank);
        assertEq(pm.maintainerFund(), fund);
    }

    function test_move_emptyTank_maintainerPays_oncePerDay_notFromTheSecurityBudget() public {
        _drainTank();
        uint256 fund = pm.maintainerFund();
        (bytes memory ctx, uint256 vd) = _validate(_move(memberA1));
        assertEq(vd >> 208, 0, "the first one now");
        ep.settle(pm, 0, _move(memberA1), ctx, GAS_USED);
        assertLt(pm.maintainerFund(), fund);
        assertEq(pm.securityOpsUsed(memberA1), 0);
        uint256 next = block.timestamp + pm.MOVE_COOLDOWN();
        assertEq(pm.nextMoveAt(memberA1), next);
        (, vd) = _validate(_move(memberA1));
        assertEq(vd >> 208, next, "the EntryPoint refuses it until then");
    }

    function test_move_oneAtATimePerBundle() public {
        _drainTank();
        _validate(_move(memberA1));
        _refused(_move(memberA1), "Paymaster: move pending");
    }

    function test_move_stillSponsoredAfterTheSecurityBudgetIsSpent() public {
        _drainTank();
        bytes memory leave = _exec(address(registry), 0, abi.encodeWithSignature("leave(address)", address(0)));
        for (uint256 i; i < pm.SECURITY_OPS_PER_ACCOUNT(); ++i) {
            _run(_op(memberA1, leave));
        }
        _refused(_op(memberA1, leave), "Paymaster: tank empty");
        _run(_move(memberA1));
    }

    function test_move_sarrafQuotaUsedUp_doesNotBlockIt() public {
        for (uint256 i; i < 2 * SARRAF_OPS; ++i) {
            _validate(_op(sarrafA, _exec(address(pool))));
        }
        _refused(_op(sarrafA, _exec(address(pool))), "Paymaster: daily quota");
        _refused(_op(memberA1, _exec(address(iou))), "Paymaster: daily quota");
        uint256 tank = pm.tankOf(sarrafA);
        _validate(_move(memberA1));
        assertLt(pm.tankOf(sarrafA), tank, "still the sarraf's tank when it can pay");
    }

    function test_move_removedMember() public {
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        uint256 fund = pm.maintainerFund();
        _run(_move(memberA1));
        assertLt(pm.maintainerFund(), fund);
        _refused(_move(outsider), "Paymaster: not a member");
    }

    function test_move_boundedPerSarrafPerDay() public {
        _drainTank();
        uint256 perDay = pm.MOVES_PER_DAY();
        uint256 accepted;
        for (uint256 i; i < 3 * perDay; ++i) {
            address m = address(uint160(0x9000 + i));
            vm.prank(sarrafA);
            registry.addMember(m);
            try ep.validate(pm, _move(m)) returns (bytes memory, uint256) {
                accepted++;
            } catch {}
        }
        assertEq(accepted, 2 * perDay);
    }

    function test_move_onlyWhenNothingElseRidesAlong() public {
        _drainTank();
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(
            address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1)
        );
        calls[1] = DovizirPaymaster.Call(address(iou), 0, "");
        _refused(_op(memberA1, _batch(calls)), "Paymaster: tank empty");
    }
}
