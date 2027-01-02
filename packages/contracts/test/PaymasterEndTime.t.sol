// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase} from "./PaymasterBase.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

/// Every sponsored op ends, whatever path pays for it.
contract PaymasterEndTimeTest is PaymasterBase {
    function _ends(UserOperation memory op) internal {
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(1_234_567));
        (, uint256 vd) = _validate(op);
        assertEq(uint48(vd >> 160), 1_234_567, "validUntil");
        assertEq(uint160(vd), 0, "not a signature failure");
    }

    function test_withoutAnEndTime_isRefused() public {
        UserOperation memory op = _op(memberA1, _exec(address(iou)));
        op.paymasterAndData = abi.encodePacked(address(pm));
        _refused(op, "Paymaster: no end time");
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(0));
        _refused(op, "Paymaster: no end time");
    }

    function test_everyPath_carriesTheEndTime() public {
        bytes memory leave = _exec(address(registry), 0, abi.encodeWithSignature("leave(address)", address(0)));
        _ends(_op(memberA1, _exec(address(iou)))); // the sarraf's tank
        _ends(_op(sarrafA, _exec(address(pool)))); // a desk's own
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
        _ends(_op(memberA1, leave)); // security, the maintainer's
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        _issueBacked(sarrafA, memberA1, 1e6);
        bytes memory move = abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1e6);
        _ends(_op(memberA1, _exec(address(pool), 0, move)));
    }

    /// An op over the day's quota keeps both times; the next one, sent after
    /// midnight with a new end time, is due at once.
    function test_deferredOp_keepsItsEndTime_andRunsAfterMidnight() public {
        _run(_op(memberA1, _exec(address(iou)))); // today is the budget's day
        for (uint256 i; i < OPS; ++i) _validate(_op(memberA1, _exec(address(iou))));
        uint256 midnight = (block.timestamp / 1 days + 1) * 1 days;
        uint256 snap = vm.snapshotState();
        (, uint256 vd) = _validate(_op(memberA1, _exec(address(iou))));
        assertEq(_due(vd), midnight);
        assertEq(uint48(vd >> 160), block.timestamp + 10 minutes);
        vm.revertToState(snap); // the EntryPoint refuses it (AA32)
        vm.warp(midnight + 1);
        (, vd) = _validate(_op(memberA1, _exec(address(iou))));
        assertLe(_due(vd), block.timestamp, "due");
        assertEq(uint48(vd >> 160), block.timestamp + 10 minutes, "and not over");
    }
}
