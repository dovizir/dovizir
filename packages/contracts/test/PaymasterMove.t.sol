// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";

/// Gas never stops a member moving to another sarraf, and moving back and forth
/// is rate limited for sponsorship.
contract PaymasterMoveTest is PaymasterBase {
    uint256 internal constant HELD = 10e6;

    function setUp() public override {
        super.setUp();
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        _issueBacked(sarrafA, memberA1, HELD);
    }

    function _mig(address from, address to, uint256 amount) internal view returns (bytes memory) {
        return _exec(address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", from, to, amount));
    }

    function _moveData() internal view returns (bytes memory) {
        return _mig(sarrafA, sarrafB, 1e6);
    }

    /// A member of sarrafA holding enough to move.
    function _holder(uint256 i) internal returns (address m) {
        m = address(uint160(0x9000 + i));
        _addMember(sarrafA, m);
        _issueBacked(sarrafA, m, 1e6);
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

    function test_move_boundedPerGroupPerDay() public {
        _drainTank();
        uint256 accepted;
        for (uint256 i; i < 200; ++i) {
            address m = _holder(i);
            try ep.validate(pm, _move(m)) returns (bytes memory, uint256) {
                accepted++;
            } catch {}
        }
        // Places 2-3, 4-7, 8-15, 16-31, 32-63: one op each; 64-127, 128-201: full.
        assertEq(accepted, 62 + 2 * (2 * pm.MOVES_PER_DAY()));
    }

    function test_move_onlyWhenNothingElseRidesAlong() public {
        _drainTank();
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(
            address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1e6)
        );
        calls[1] = DovizirPaymaster.Call(address(iou), 0, "");
        _refused(_op(memberA1, _batch(calls)), "Paymaster: tank empty");
    }

    // ------------------------------------------- review F1/F2/F4: regressions

    /// A move that could only revert is not paid for.
    function test_move_thatCannotHappen_isNotSponsored() public {
        _drainTank();
        string memory why = "Paymaster: move cannot happen";
        _refused(_op(memberA1, _mig(address(1), address(2), 1e6)), why); // nothing there
        _refused(_op(memberA1, _mig(sarrafA, sarrafB, HELD + 1)), why); // more than held
        _refused(_op(memberA1, _mig(sarrafA, sarrafB, 1e6 - 1)), why); // dust
        _refused(_op(memberA1, _mig(sarrafA, sarrafA, 1e6)), why);
        _refused(_op(memberA1, _mig(sarrafA, outsider, 1e6)), why); // not certified
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(false);
        _refused(_move(memberA1), why);
    }

    function test_move_maintainerPaysAtMostSixPerAccount_forGood() public {
        _drainTank();
        for (uint256 i; i < pm.MAINTAINER_MOVES_PER_ACCOUNT(); ++i) {
            vm.warp(block.timestamp + 2 days);
            _run(_move(memberA1));
        }
        vm.warp(block.timestamp + 30 days);
        _refused(_move(memberA1), "Paymaster: move limit");
    }

    /// Accounts that are nobody's member count against the sarraf they were with.
    function test_move_budgetOfNonMembers_isPerSarrafLeft() public {
        address evil = makeAddr("evil");
        _certify(evil);
        for (uint256 i; i < 2 * pm.MOVES_PER_DAY(); ++i) {
            address m = address(uint160(0x7000 + i));
            _addMember(evil, m);
            _issueBacked(evil, m, 1e6);
            vm.prank(evil);
            registry.removeMember(m);
            _validate(_op(m, _mig(evil, sarrafB, 1e6)));
        }
        address honest = makeAddr("honest");
        _addMember(sarrafA, honest);
        _issueBacked(sarrafA, honest, 1e6);
        vm.prank(sarrafA);
        registry.removeMember(honest);
        _validate(_op(honest, _mig(sarrafA, sarrafB, 1e6)));
    }

    /// Moving in is not joining: the target pays nothing for a stranger.
    function test_move_makesNobodyAMember_soTheTargetPaysNothing() public {
        pm.depositFor{value: 1 ether}(sarrafB);
        uint256 tank = pm.tankOf(sarrafB);
        _run(_move(memberA1));
        vm.prank(memberA1);
        pool.migrate(sarrafA, sarrafB, HELD);
        assertEq(registry.sarrafOf(memberA1), address(0));
        _refused(_op(memberA1, _exec(address(iou))), "Paymaster: not a member");
        // it can still move again and secure the account, as a removed member
        vm.prank(sarrafA);
        sarrafRegistry.setAccepting(true);
        vm.warp(block.timestamp + 2 days);
        uint256 fund = pm.maintainerFund();
        _run(_op(memberA1, _mig(sarrafB, sarrafA, HELD)));
        assertLt(pm.maintainerFund(), fund);
        assertEq(pm.tankOf(sarrafB), tank);
    }
}
