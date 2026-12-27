// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase, MockDesk} from "./PaymasterBase.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";

/// Locked gas (bought with deposit charges) and the per-member reserve.
contract PaymasterReserveTest is PaymasterBase {
    address internal out = makeAddr("out");

    function setUp() public override {
        super.setUp();
        // Start the tank empty: only what each test puts there.
        vm.prank(sarrafA);
        pm.withdraw(payable(out), type(uint256).max);
    }

    function _pay() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(address(iou)));
    }

    /// Leaving the sarraf: a security call.
    function _leave() internal view returns (UserOperation memory) {
        return _op(memberA1, _exec(address(registry), 0, abi.encodeCall(MemberRegistry.leave, (address(0)))));
    }

    function test_lockedIsSpentBeforeTheSarrafsOwn() public {
        pm.depositLocked{value: 10 ether}(sarrafA);
        pm.depositFor{value: 1 ether}(sarrafA);
        uint256 tank = pm.tankOf(sarrafA);
        _run(_pay());
        uint256 cost = tank - pm.tankOf(sarrafA);
        assertEq(pm.lockedOf(sarrafA), 10 ether - cost);
        assertEq(pm.withdrawable(sarrafA), 1 ether);
    }

    function test_ordinaryOpsLeaveTheReserve_securityOpsMayUseIt() public {
        // One member: 2 CELO held back.
        pm.depositLocked{value: pm.RESERVE_PER_MEMBER()}(sarrafA);
        assertEq(pm.spendable(sarrafA), 0);
        _refused(_pay(), "Paymaster: tank empty");
        uint256 fund = pm.maintainerFund();
        uint256 locked = pm.lockedOf(sarrafA);
        _run(_leave());
        assertEq(pm.maintainerFund(), fund, "the reserve pays, not the maintainer");
        assertLt(pm.lockedOf(sarrafA), locked);
        assertEq(pm.tankOf(sarrafA), pm.lockedOf(sarrafA));
        assertEq(pm.securityOpsUsed(memberA1), 1, "bounded like the fallback");
        _assertSolvent(_desks(sarrafA));
    }

    function test_reserveCannotBeDrainedByOneAccount_thenTheMaintainerStillPays() public {
        pm.depositLocked{value: 2 ether}(sarrafA);
        uint256 per = pm.SECURITY_OPS_PER_ACCOUNT();
        for (uint256 i; i < per; ++i) {
            _run(_leave());
        }
        _refused(_leave(), "Paymaster: tank empty");
    }

    function test_withNoReserveLeft_theMaintainerFallbackStillWorks() public {
        uint256 fund = pm.maintainerFund();
        _run(_leave());
        assertLt(pm.maintainerFund(), fund, "a member is never trapped");
    }

    function test_noReserveOnTheSarrafsOwnMoney() public {
        pm.depositFor{value: 0.01 ether}(sarrafA);
        assertEq(pm.spendable(sarrafA), 0.01 ether);
        _run(_pay());
    }

    function test_withdrawNeverTakesLocked_evenWithAnOpInFlight() public {
        pm.depositLocked{value: 10 ether}(sarrafA);
        pm.depositFor{value: 1 ether}(sarrafA);
        UserOperation memory op = _pay();
        (bytes memory ctx,) = _validate(op);
        vm.prank(sarrafA);
        pm.withdraw(payable(out), type(uint256).max);
        assertGe(pm.tankOf(sarrafA), 10 ether - ep.prefund(op));
        ep.settle(pm, 0, op, ctx, GAS_USED);
        assertGe(pm.tankOf(sarrafA), pm.lockedOf(sarrafA));
        _assertSolvent(_desks(sarrafA));
    }

    function test_memberCountFollowsMembership() public {
        assertEq(registry.memberCount(sarrafA), 1);
        _addMember(sarrafA, out);
        assertEq(registry.memberCount(sarrafA), 2);
        vm.prank(sarrafA);
        registry.removeMember(out);
        assertEq(registry.memberCount(sarrafA), 1);
        vm.prank(memberA1);
        registry.leave(address(0));
        assertEq(registry.memberCount(sarrafA), 0);
    }

    // --------------------------------------------- review of c649d06 (PR #124)

    function test_failedTopUpsNeverSpendLockedGas() public {
        MockDesk desk = new MockDesk();
        pm.depositLocked{value: 2 ether}(address(desk));
        usdt.mint(address(desk), 100e6);
        uint256 fund = pm.maintainerFund();
        for (uint256 i; i < 5; ++i) {
            // an impossible minimum: the swap fails, the USDT comes back
            _run(_fuelOp(address(desk), 2e6, 1e30, bytes32(i)));
        }
        assertEq(pm.tankOf(address(desk)), 2 ether, "untouched");
        assertEq(pm.lockedOf(address(desk)), 2 ether);
        assertLt(pm.maintainerFund(), fund, "the maintainer paid");
        assertEq(usdt.balanceOf(address(desk)), 100e6 - 5 * pm.FUEL_FAIL_FEE(), "and kept the fail fee");
    }

    function test_failedTopUpStillUsesTheDesksOwnFreeGas() public {
        MockDesk desk = new MockDesk();
        pm.depositLocked{value: 2 ether}(address(desk));
        pm.depositFor{value: 1 ether}(address(desk));
        usdt.mint(address(desk), 100e6);
        uint256 fund = pm.maintainerFund();
        _run(_fuelOp(address(desk), 2e6, 1e30, "x"));
        assertEq(pm.maintainerFund(), fund);
        assertLt(pm.tankOf(address(desk)), 3 ether);
        assertEq(pm.lockedOf(address(desk)), 2 ether);
        assertEq(usdt.balanceOf(address(desk)), 100e6, "no fee");
    }

    function test_theReserveHeldBackHasACeiling() public {
        for (uint160 i = 1; i <= 150; ++i) {
            _addMember(sarrafA, address(0x200000 + i));
        }
        pm.depositLocked{value: 500 ether}(sarrafA);
        assertEq(pm.spendable(sarrafA), 500 ether - pm.MAX_RESERVE());
    }
}
