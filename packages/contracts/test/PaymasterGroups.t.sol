// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";

/// Audit 2027-01: a sarraf's own accounts must not use up the budgets that pay
/// for its real members' moves and key changes.
contract PaymasterGroupsTest is PaymasterBase {
    address internal victim = makeAddr("victim");
    address internal former = makeAddr("former"); // left the honest sarrafB
    uint256 internal made;

    function setUp() public override {
        super.setUp();
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        _addMember(sarrafA, victim);
        _issueBacked(sarrafA, victim, 50e6);
        _addMember(sarrafB, former);
        vm.prank(former);
        registry.leave(address(0));
        pm.deposit{value: 100 ether}();
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
    }

    function _move() internal view returns (bytes memory) {
        return _exec(address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1e6));
    }

    function _secure() internal view returns (bytes memory) {
        return _exec(address(rec), 0, abi.encodeWithSignature("setRecoverer(address)", address(0)));
    }

    /// Would the EntryPoint let this op run now? (State is left untouched.)
    function _today(address who, bytes memory data) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        try ep.validate(pm, _op(who, data)) returns (bytes memory, uint256 vd) {
            ok = _due(vd) <= block.timestamp;
        } catch {}
        vm.revertToState(snap);
    }

    function _new() internal returns (address s) {
        s = address(uint160(0xBAD0000 + made++));
        _addMember(sarrafA, s);
    }

    function _emptyTank() internal {
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
    }

    /// `n` new accounts of sarrafA each send what they can today.
    function _crowd(uint256 n, bool removed) internal {
        for (uint256 i; i < n; ++i) {
            address s = _new();
            _issueBacked(sarrafA, s, 1e6);
            if (_today(s, _move())) _run(_op(s, _move()));
            if (removed) {
                vm.prank(sarrafA);
                registry.removeMember(s);
            }
            while (_today(s, _secure())) _run(_op(s, _secure()));
        }
    }

    function test_newAccounts_cannotCrowdOutAnEarlierMember() public {
        _emptyTank();
        for (uint256 day; day < 3; ++day) {
            _crowd(60, false);
            assertTrue(_today(victim, _move()), "the move is paid");
            assertTrue(_today(victim, _secure()), "so is the key change");
            vm.warp(block.timestamp + 1 days);
        }
    }

    /// Accounts without a sarraf no longer share one budget across sarrafs.
    function test_removedAccounts_cannotCrowdOutAnotherSarrafsFormerMember() public {
        _emptyTank();
        _crowd(60, true);
        assertTrue(_today(former, _secure()));
        assertTrue(_today(victim, _secure()));
    }

    /// Spoilers put in the victim's own group in advance run out for good.
    function test_spoilersInTheSameGroup_runOut() public {
        _crowd(5, false); // places 3 to 7
        address late = makeAddr("late");
        _addMember(sarrafA, late); // place 8, with spoilers at 9 to 15
        _emptyTank();
        address[] memory spoilers = new address[](7);
        for (uint256 i; i < 7; ++i) spoilers[i] = _new();
        uint256 blocked;
        for (uint256 day; day < 10; ++day) {
            for (uint256 i; i < 7; ++i) {
                while (_today(spoilers[i], _secure())) _run(_op(spoilers[i], _secure()));
            }
            if (!_today(late, _secure())) ++blocked;
            vm.warp(block.timestamp + 1 days);
        }
        assertEq(blocked, 2, "7 accounts x 6 ops = two full days, never again");
    }

    /// Nor can the sarraf move the victim to a later group, where its own are.
    function test_removingAndAddingAgain_keepsThePlace() public {
        address group = registry.budgetOf(victim, true);
        for (uint256 i; i < 20; ++i) _new();
        vm.startPrank(sarrafA);
        registry.removeMember(victim);
        assertEq(registry.budgetOf(victim, true), group, "the same after removal");
        registry.addMember(victim);
        vm.stopPrank();
        assertEq(registry.budgetOf(victim, true), group);
        assertEq(registry.placeOf(sarrafA, victim), 2);
    }

    /// Moves a sarraf's own tank pays do not use up what the maintainer pays.
    function test_movesPaidByTheTank_leaveTheMaintainersBudget() public {
        for (uint256 i; i <= SARRAF_OPS; ++i) _run(_op(sarrafA, _exec(address(pool))));
        uint256 fund = pm.maintainerFund();
        for (uint256 i; i < 25; ++i) {
            address s = _new();
            _issueBacked(sarrafA, s, 1e6);
            assertTrue(_today(s, _move()));
            _run(_op(s, _move()));
            assertFalse(_today(s, _move()), "once a day each");
        }
        assertEq(pm.maintainerFund(), fund);
        (, uint64 count,) = pm.moveUsageOf(registry.budgetOf(victim, true));
        assertEq(count, 0);
    }
}
