// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase, MockDesk} from "./PaymasterBase.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";

/// Findings of the adversarial review of the sarraf tanks, pinned.
contract PaymasterTankReviewTest is PaymasterBase {
    MockDesk internal desk;

    function setUp() public override {
        super.setUp();
        desk = new MockDesk();
        usdt.mint(address(desk), 100e6);
        _certify(sarrafB);
        pm.depositFor{value: 1 ether}(sarrafB);
    }

    /// The token checks the clock inside validation, so the bundler has to be
    /// told when a top-up expires: without validUntil a submitter times
    /// validBefore to pass simulation and revert the whole bundle on chain.
    function test_topUp_tellsTheBundlerWhenItExpires() public {
        UserOperation memory op = _fuelOp(address(desk), 5e6, 0.1 ether, "n1");
        uint256 validBefore = block.timestamp + 100;
        op.paymasterAndData = abi.encodePacked(
            address(pm),
            abi.encode(DovizirPaymaster.Fuel(5e6, 0.1 ether, validBefore, "n1", hex"00"))
        );
        (, uint256 validationData) = _validate(op);
        assertEq(uint48(validationData >> 160), validBefore - 1, "validUntil = the authorization's last good second");
        assertEq(validationData >> 208, 0, "no validAfter");
    }

    function test_topUp_withoutExpiry_hasNoValidUntil() public {
        (, uint256 validationData) = _validate(_fuelOp(address(desk), 5e6, 0.1 ether, "n1"));
        assertEq(validationData, 0);
    }

    /// Any certified sarraf can add any free address without its consent. That
    /// must not take away an account's sponsored access to its OWN tank.
    function test_forcedMembership_cannotLockADesksOwnTank() public {
        pm.depositFor{value: 0.5 ether}(address(desk));
        _addMember(sarrafB, address(desk));
        uint256 theirs = pm.tankOf(sarrafB);

        UserOperation memory op = _op(
            address(desk),
            _exec(address(pm), 0, abi.encodeCall(DovizirPaymaster.withdraw, (payable(address(desk)), 0.1 ether)))
        );
        _run(op);
        assertLt(pm.tankOf(address(desk)), 0.5 ether, "paid from its own tank");
        assertEq(pm.tankOf(sarrafB), theirs, "not from the sarraf that claimed it");

        // and its first steps as a desk (approving USDT) still work
        _run(_op(address(desk), _exec(address(usdt), 0, abi.encodeWithSignature("approve(address,uint256)", pool, 1))));
    }

    /// A member with no coin of its own is still paid for by its sarraf, and
    /// still cannot touch USDT on the sarraf's tank.
    function test_member_withoutItsOwnTank_isUnchanged() public {
        uint256 tank = pm.tankOf(sarrafA);
        _run(_op(memberA1, _exec(address(iou))));
        assertLt(pm.tankOf(sarrafA), tank);
        _refused(
            _op(memberA1, _exec(address(usdt), 0, abi.encodeWithSignature("approve(address,uint256)", pool, 1))),
            "Paymaster: target not allowed"
        );
    }
}
