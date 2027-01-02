// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm, VmSafe} from "forge-std/Vm.sol";
import {SarrafRegistry} from "../src/SarrafRegistry.sol";

/// The business check, for tests that are about something else.
library Business {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// Approves `sarraf`. A system without an approver gets one first. Call it
    /// outside a prank.
    function approve(SarrafRegistry reg, address sarraf) internal {
        if (reg.businessApprover() == address(0)) {
            address m = reg.maintainer();
            vm.prank(m);
            reg.setBusinessApprover(address(0xB12));
        }
        address approver = reg.businessApprover();
        vm.prank(approver);
        reg.approveBusiness(sarraf);
    }

    /// `evaluate()` by the pranked caller, approved first if it never was.
    function evaluate(SarrafRegistry reg) internal {
        (VmSafe.CallerMode mode, address sender,) = vm.readCallers();
        if (mode != VmSafe.CallerMode.None) vm.stopPrank(); // any call would use up a single prank
        if (reg.businessApprovedAt(sender) == 0) approve(reg, sender);
        if (mode == VmSafe.CallerMode.RecurrentPrank) vm.startPrank(sender);
        else if (mode == VmSafe.CallerMode.Prank) vm.prank(sender);
        reg.evaluate();
    }
}
