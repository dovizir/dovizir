// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Business} from "./Business.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";

/// Sealed payments of new sarrafs' customers, on the system as it is deployed:
/// whatever number of sarrafs opens without a certification, the maintainer
/// pays for one sarraf's share of steps a day, and a certified sarraf's
/// customers are served as before.
contract SealedNewSarrafsTest is Test {
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    MockEntryPoint internal ep;
    address internal maintainer = makeAddr("maintainer");
    address internal opener = makeAddr("opener");
    address internal payee = makeAddr("payee");

    uint256 internal constant GAS_USED = 120_000;
    uint256 internal constant KEYS = 0xC0570000;

    function setUp() public {
        usdt = new MockUsdt();
        v = (new DeployV1()).deploy(address(this), maintainer, address(usdt));
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        ep = MockEntryPoint(v.entryPoint);
        vm.prank(maintainer);
        v.sealedPay.setOpener(opener);
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        vm.fee(0.1 gwei);
        vm.deal(address(this), 1_000_000 ether);
        v.paymaster.deposit{value: 10 ether}();
    }

    function _back(address sarraf, uint256 amount) internal {
        usdt.mint(sarraf, amount);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), amount);
        v.pool.deposit(amount);
        vm.stopPrank();
    }

    /// A sarraf that was never certified: it adds one customer who signed for
    /// it, hands over some hawala and takes its gas back.
    function _newSarraf(uint256 i) internal returns (address sarraf, address customer) {
        sarraf = address(uint160(0xFA4E0000 + i));
        customer = vm.addr(KEYS + i);
        _back(sarraf, 20e6);
        v.paymaster.depositFor{value: v.memberRegistry.newSarrafGas()}(sarraf);
        uint256 deadline = block.timestamp + 1 days;
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(KEYS + i, v.memberRegistry.consentDigest(customer, sarraf, deadline));
        uint256 gas_ = v.paymaster.withdrawable(sarraf);
        vm.startPrank(sarraf);
        v.memberRegistry.addMemberWithConsent(customer, 1, deadline, abi.encodePacked(r, s, sv));
        v.pool.issue(customer, 10e6);
        v.paymaster.withdraw(payable(makeAddr("out")), gas_);
        vm.stopPrank();
        assertEq(v.sarrafRegistry.firstCertifiedAt(sarraf), 0);
    }

    /// `payer` seals 1 hawala of `sarraf` to the payee; the server's opening of it.
    function _sealed(address payer, address sarraf, uint256 salt) internal returns (UserOperation memory op) {
        uint256 id = v.pool.trancheId(sarraf);
        bytes32 seal = v.sealedPay.sealOf(payer, id, 1e6, payee, bytes32(salt));
        vm.prank(payer);
        v.iou.safeTransferFrom(payer, address(v.sealedPay), id, 1e6, abi.encode(seal));
        op.sender = opener;
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        op.callData = abi.encodeWithSelector(
            bytes4(0xb61d27f6),
            address(v.sealedPay),
            uint256(0),
            abi.encodeCall(v.sealedPay.open, (payer, id, 1e6, payee, bytes32(salt)))
        );
        op.callGasLimit = 250_000;
        op.verificationGasLimit = 300_000;
        op.preVerificationGas = 50_000;
        op.maxFeePerGas = 0.1 gwei;
    }

    function _run(UserOperation memory op) internal {
        (bytes memory ctx,) = ep.validate(v.paymaster, op);
        ep.settle(v.paymaster, 0, op, ctx, GAS_USED);
    }

    function test_twentyOneNewSarrafs_shareTwentySteps() public {
        // A certified sarraf with a customer and an empty tank, and one with gas.
        address[2] memory certified = [makeAddr("certified"), makeAddr("certified with gas")];
        address[2] memory customer = [makeAddr("customer"), makeAddr("customer 2")];
        for (uint256 i; i < 2; ++i) _back(certified[i], 200_000e6);
        vm.warp(block.timestamp + 7 days + 1);
        for (uint256 i; i < 2; ++i) {
            vm.prank(certified[i]);
            Business.evaluate(v.sarrafRegistry);
            vm.startPrank(certified[i]);
            v.memberRegistry.addMember(customer[i]);
            v.pool.issue(customer[i], 10e6);
            vm.stopPrank();
        }
        v.paymaster.depositFor{value: 1 ether}(certified[1]);

        UserOperation[] memory ops = new UserOperation[](21);
        for (uint256 i; i < 21; ++i) {
            (address sarraf, address payer) = _newSarraf(i);
            ops[i] = _sealed(payer, sarraf, i);
        }

        uint256 fund = v.paymaster.maintainerFund();
        for (uint256 i; i < 20; ++i) {
            _run(ops[i]);
            uint256 left = v.paymaster.maintainerFund();
            assertLt(left, fund, "the maintainer pays");
            fund = left;
        }
        vm.expectRevert("Sealed: maintainer budget");
        ep.validate(v.paymaster, ops[20]);

        // The certified sarrafs' customers: the maintainer's share of one, the tank of the other.
        _run(_sealed(customer[0], certified[0], 100));
        assertLt(v.paymaster.maintainerFund(), fund, "the maintainer pays");
        fund = v.paymaster.maintainerFund();
        uint256 tank = v.paymaster.tankOf(certified[1]);
        _run(_sealed(customer[1], certified[1], 101));
        assertEq(v.paymaster.maintainerFund(), fund);
        assertLt(v.paymaster.tankOf(certified[1]), tank, "its own tank pays");

        // The next day there are twenty again.
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        _run(_sealed(vm.addr(KEYS + 20), address(uint160(0xFA4E0000 + 20)), 102));
    }
}
