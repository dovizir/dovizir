// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterTankForkTest, UserOperation} from "./PaymasterTank.fork.t.sol";

/// Audit 2027-01: a payment whose bundle reverted stays public in its calldata.
/// On the real EntryPoint nobody can run it after its end time.
contract PaymasterStaleOpForkTest is PaymasterTankForkTest {
    function _pay(uint192 key, address to, uint256 tid) internal view returns (UserOperation memory op) {
        bytes memory t = abi.encodeWithSignature(
            "safeTransferFrom(address,address,uint256,uint256,bytes)", desk, to, tid, uint256(100e6), bytes("")
        );
        op = _op(desk, abi.encodeWithSignature("execute(address,uint256,bytes)", address(v.iou), uint256(0), t));
        op.nonce = EP.getNonce(desk, key);
        _sign(op, deskPk);
    }

    function _list(UserOperation memory op) internal pure returns (UserOperation[] memory ops) {
        ops = new UserOperation[](1);
        ops[0] = op;
    }

    function test_fork_paymentFromARevertedBundle_cannotBeReplayed() public {
        if (!forked) return vm.skip(true);
        address bundler = makeAddr("bundler");
        address payee = makeAddr("payee");
        uint256 tid = uint256(uint160(sarraf));
        FACTORY.createAccount(deskOwners, 0);
        vm.deal(sarraf, 20 ether);
        vm.startPrank(sarraf);
        v.memberRegistry.addMember(desk);
        v.pool.issue(desk, 500e6);
        vm.stopPrank();

        // Separate nonce keys: the end time alone has to stop the old one.
        UserOperation memory a = _pay(1_000, payee, tid);
        uint256 end = block.timestamp + 10 minutes;
        vm.expectRevert(abi.encodeWithSignature("FailedOp(uint256,string)", 0, "AA33 reverted: Paymaster: tank empty"));
        vm.prank(bundler, bundler);
        EP.handleOps(_list(a), payable(bundler));

        vm.prank(sarraf);
        pm.depositFor{value: 10 ether}(sarraf);
        vm.warp(end + 1); // from here the app lets the member pay again
        UserOperation memory b = _pay(2_000, payee, tid);
        vm.prank(bundler, bundler);
        EP.handleOps(_list(b), payable(bundler));

        vm.expectRevert(
            abi.encodeWithSignature("FailedOp(uint256,string)", 0, "AA32 paymaster expired or not due")
        );
        vm.prank(payee, payee);
        EP.handleOps(_list(a), payable(payee));
        assertEq(v.iou.balanceOf(payee, tid), 100e6, "paid once");
    }
}
