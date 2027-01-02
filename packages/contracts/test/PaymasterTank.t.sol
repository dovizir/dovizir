// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PaymasterBase, MockDesk} from "./PaymasterBase.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";
import {MockTankSwap} from "../script/mocks/MockTankSwap.sol";

/// A swap that takes the USDT and gives nothing, or fails.
contract RogueSwap {
    bool public reverts;
    uint256 public give;

    function set(bool reverts_, uint256 give_) external {
        (reverts, give) = (reverts_, give_);
    }

    function swap(uint256 usdtIn, uint256, address recipient) external returns (uint256) {
        require(!reverts, "rogue");
        (bool ok,) = msg.sender.staticcall("");
        ok;
        MockTankSwapToken(address(token)).transferFrom(msg.sender, address(this), usdtIn);
        (ok,) = recipient.call{value: give}("");
        return give;
    }

    address public token;

    constructor(address token_) {
        token = token_;
    }

    receive() external payable {}
}

interface MockTankSwapToken {
    function transferFrom(address, address, uint256) external returns (bool);
}

/// Each sarraf pays for its own members: tank accounting, who pays what, the
/// maintainer's bounded share and the USDT top-up, including the attacks.
contract PaymasterTankTest is PaymasterBase {
    MockDesk internal desk; // an uncertified desk with USDT and no CELO
    MockDesk internal desk2;

    function setUp() public override {
        super.setUp();
        desk = new MockDesk();
        desk2 = new MockDesk();
        usdt.mint(address(desk), 100e6);
        usdt.mint(address(desk2), 100e6);
    }

    function _pay(address who) internal view returns (UserOperation memory) {
        return _op(who, _exec(address(iou)));
    }

    function _cost(UserOperation memory op) internal view returns (uint256) {
        return ep.prefund(op);
    }

    // -------------------------------------------------------- who pays what

    function test_memberOp_isChargedToItsSarraf_atActualCost() public {
        uint256 tank = pm.tankOf(sarrafA);
        uint256 fund = pm.maintainerFund();
        uint256 taken = _run(_pay(memberA1));
        uint256 charged = tank - pm.tankOf(sarrafA);
        assertGe(charged, taken, "never below what the EntryPoint took");
        assertLe(charged - taken, pm.POSTOP_GAS() * PRICE, "overcharge bounded by the postOp allowance");
        assertEq(pm.maintainerFund(), fund, "the maintainer pays nothing");
        _assertSolvent(_desks(sarrafA));
    }

    function test_movedMember_isChargedToTheNewSarraf() public {
        _certify(sarrafB);
        pm.depositFor{value: 1 ether}(sarrafB);
        vm.prank(address(pool));
        registry.rehome(memberA1, sarrafB);
        uint256 a = pm.tankOf(sarrafA);
        uint256 b = pm.tankOf(sarrafB);
        _run(_pay(memberA1));
        assertEq(pm.tankOf(sarrafA), a);
        assertLt(pm.tankOf(sarrafB), b);
    }

    function test_emptyTank_refusesMembers_untilToppedUp() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
        _refused(_pay(memberA1), "Paymaster: tank empty");
        _refused(_op(sarrafA, _exec(address(pool))), "Paymaster: tank empty");
        pm.depositFor{value: 0.01 ether}(sarrafA); // anyone may
        _run(_pay(memberA1));
    }

    function test_oneSarrafsTank_neverPaysAnothers() public {
        _certify(sarrafB);
        address m = makeAddr("memberB");
        _addMember(sarrafB, m);
        _refused(_pay(m), "Paymaster: tank empty");
        assertEq(pm.tankOf(sarrafA), 1 ether);
    }

    /// v0.6 validates the whole bundle before any postOp.
    function test_bundle_cannotOverdrawATank() public {
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
        uint256 one = _cost(_pay(memberA1));
        pm.depositFor{value: 2 * one + one / 2}(sarrafA);
        _validate(_pay(memberA1));
        _validate(_pay(memberA1));
        _refused(_pay(memberA1), "Paymaster: tank empty");
    }

    function test_withdraw_cannotTakeWhatIsReserved() public {
        UserOperation memory op = _pay(memberA1);
        (bytes memory ctx,) = _validate(op);
        uint256 free = pm.tankOf(sarrafA);
        assertEq(free, 1 ether - _cost(op), "reserved is out of the tank");
        vm.prank(sarrafA);
        vm.expectRevert(bytes("Paymaster: more than the tank"));
        pm.withdraw(payable(sarrafA), free + 1);
        address out = makeAddr("out");
        vm.prank(sarrafA);
        pm.withdraw(payable(out), free - 1);
        ep.settle(pm, 0, op, ctx, GAS_USED); // the charge is still paid
        assertEq(out.balance, free - 1);
        vm.prank(sarrafA);
        pm.withdraw(payable(out), type(uint256).max);
        assertEq(pm.tankOf(sarrafA), 0);
        _assertSolvent(_desks(sarrafA));
    }

    function test_nobodyWithdrawsAnothersTank_notEvenTheMaintainer() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: more than the tank"));
        pm.withdraw(payable(attacker), 1);
        uint256 fund = pm.maintainerFund();
        vm.startPrank(maintainer);
        vm.expectRevert(bytes("Paymaster: more than the fund"));
        pm.withdrawTo(payable(maintainer), fund + 1);
        pm.withdrawTo(payable(maintainer), fund);
        vm.stopPrank();
        assertEq(ep.balanceOf(address(pm)), pm.tankOf(sarrafA));
    }

    function test_strayCeloIsRefused() public {
        (bool ok,) = address(pm).call{value: 1}("");
        assertFalse(ok);
    }

    function testFuzz_solvencyAcrossBundles(uint96 extra, uint8 n, uint32 used) public {
        pm.depositFor{value: bound(extra, 0, 10 ether)}(sarrafA);
        uint256 ops = bound(n, 1, OPS);
        UserOperation[] memory list = new UserOperation[](ops);
        for (uint256 i; i < ops; ++i) list[i] = _pay(memberA1);
        uint256 tank = pm.tankOf(sarrafA);
        uint256 dep = ep.balanceOf(address(pm));
        ep.bundle(pm, list, bound(used, 1, 200_000));
        assertGe(tank - pm.tankOf(sarrafA), dep - ep.balanceOf(address(pm)), "tank covers the whole spend");
        _assertSolvent(_desks(sarrafA));
    }

    // ------------------------------------------------- the desk's own calls

    function _withdrawCall(address acct) internal view returns (bytes memory) {
        return _exec(address(pm), 0, abi.encodeCall(DovizirPaymaster.withdraw, (payable(acct), 1)));
    }

    function test_deskMayWithdrawAndSell_memberMayNot() public {
        _run(_op(sarrafA, _withdrawCall(sarrafA)));
        _refused(_op(memberA1, _withdrawCall(memberA1)), "Paymaster: target not allowed");
        bytes memory sell = _exec(address(swap), 0, abi.encodeCall(MockTankSwap.sellCelo, (0, sarrafA)));
        _run(_op(sarrafA, sell));
        _refused(_op(memberA1, sell), "Paymaster: target not allowed");
        // nothing else on the paymaster or the swap
        _refused(
            _op(sarrafA, _exec(address(pm), 0, abi.encodeCall(DovizirPaymaster.withdrawUsdt, (sarrafA)))),
            "Paymaster: target not allowed"
        );
        _refused(_op(sarrafA, _exec(address(swap))), "Paymaster: target not allowed");
    }

    function test_uncertifiedDeskWithATank_paysItsOwnWay() public {
        address d = makeAddr("newDesk");
        _refused(_op(d, _exec(address(usdt))), "Paymaster: not a member");
        pm.depositFor{value: 0.1 ether}(d);
        _run(_op(d, _exec(address(usdt)))); // its first deposit
        assertLt(pm.tankOf(d), 0.1 ether);
    }

    // --------------------------------------------- the maintainer's share

    function _leave(address who) internal view returns (UserOperation memory) {
        return _op(who, _exec(address(registry), 0, abi.encodeCall(MemberRegistry.leave, (address(0)))));
    }

    function _drainTank() internal {
        vm.prank(sarrafA);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
    }

    function test_security_sarrafPaysWhileItCan() public {
        uint256 fund = pm.maintainerFund();
        _run(_leave(memberA1));
        assertEq(pm.maintainerFund(), fund);
        assertEq(pm.securityOpsUsed(memberA1), 0);
    }

    function test_security_maintainerPaysWhenTheTankIsEmpty() public {
        _drainTank();
        uint256 fund = pm.maintainerFund();
        uint256 taken = _run(_leave(memberA1));
        assertGe(fund - pm.maintainerFund(), taken);
        _assertSolvent(_desks(sarrafA));
    }

    function test_security_coversKeysAndRecoveryChoices_notMoney() public {
        _drainTank();
        bytes[5] memory ok_ = [
            _exec(memberA1, 0, abi.encodeWithSelector(bytes4(0x29565e3b), bytes32(uint256(1)), bytes32(uint256(2)))),
            _exec(memberA1, 0, abi.encodeWithSelector(bytes4(0x89625b57), uint256(0), bytes(""))),
            _exec(address(rec), 0, abi.encodeCall(RecoveryModule.setRecoverer, (address(0)))),
            _exec(address(rec), 0, abi.encodeCall(RecoveryModule.setDovizirRecovery, (false))),
            _exec(address(rec), 0, abi.encodeCall(RecoveryModule.cancel, (memberA1)))
        ];
        for (uint256 i; i < ok_.length; ++i) {
            _validate(_op(memberA1, ok_[i]));
        }
        _refused(_pay(memberA1), "Paymaster: tank empty");
        // a payment cannot ride along
        DovizirPaymaster.Call[] memory calls = new DovizirPaymaster.Call[](2);
        calls[0] = DovizirPaymaster.Call(
            address(rec), 0, abi.encodeCall(RecoveryModule.setRecoverer, (address(0)))
        );
        calls[1] = DovizirPaymaster.Call(address(iou), 0, "");
        _refused(_op(memberA1, _batch(calls)), "Paymaster: tank empty");
    }

    /// An abandoned desk with an empty tank cannot keep its members' balances.
    function test_security_coversMovingOffADeadDesk() public {
        _certify(sarrafB);
        vm.prank(sarrafB);
        sarrafRegistry.setAccepting(true);
        _issueBacked(sarrafA, memberA1, 1e6);
        _drainTank();
        bytes memory move = _exec(
            address(pool), 0, abi.encodeWithSignature("migrate(address,address,uint256)", sarrafA, sarrafB, 1e6)
        );
        uint256 fund = pm.maintainerFund();
        _validate(_op(memberA1, move));
        assertLt(pm.maintainerFund(), fund);
        _refused(
            _op(memberA1, _exec(address(pool), 0, abi.encodeWithSignature("redeem(address,uint256)", sarrafA, 1))),
            "Paymaster: tank empty"
        );
    }

    function test_security_boundedPerAccountForGood() public {
        _drainTank();
        for (uint256 i; i < pm.SECURITY_OPS_PER_ACCOUNT(); ++i) {
            _run(_leave(memberA1));
        }
        _refused(_leave(memberA1), "Paymaster: tank empty");
        vm.warp(block.timestamp + 30 days);
        _refused(_leave(memberA1), "Paymaster: tank empty");
    }

    /// A sarraf with sybil members and an empty tank draws at most today's and
    /// tomorrow's budget (the usual first-day bound) per group of its members,
    /// and 200 more members make only 8 groups.
    function test_security_boundedPerGroupPerDay() public {
        _drainTank();
        uint256 accepted;
        for (uint256 i; i < 200; ++i) {
            address m = address(uint160(0x9000 + i));
            vm.prank(sarrafA);
            registry.addMember(m);
            try ep.validate(pm, _leave(m)) returns (bytes memory, uint256) {
                accepted++;
            } catch {}
        }
        // Places 2-3, 4-7, 8-15, 16-31, 32-63: one op each; 64-127, 128-201: full.
        assertEq(accepted, 62 + 2 * (2 * pm.SECURITY_OPS_PER_DAY()));
    }

    function test_security_removedMember_keepsItsKeys_strangerDoesNot() public {
        vm.prank(sarrafA);
        registry.removeMember(memberA1);
        bytes memory add =
            _exec(memberA1, 0, abi.encodeWithSelector(bytes4(0x29565e3b), bytes32(uint256(1)), bytes32(uint256(2))));
        uint256 tank = pm.tankOf(sarrafA);
        _run(_op(memberA1, add));
        assertEq(pm.tankOf(sarrafA), tank, "not charged to the sarraf that removed it");
        _refused(_pay(memberA1), "Paymaster: not a member");
        _refused(_leave(memberA1), "Paymaster: not a member");
        _refused(
            _op(outsider, _exec(outsider, 0, abi.encodeWithSelector(bytes4(0xb8197367), uint256(0), bytes("")))),
            "Paymaster: not a member"
        );
    }

    function test_security_needsTheMaintainersBalance() public {
        _drainTank();
        uint256 fund = pm.maintainerFund();
        pm.depositFor{value: 1 ether}(sarrafB); // the deposit is not empty
        vm.prank(maintainer);
        pm.withdrawTo(payable(maintainer), fund);
        _refused(_leave(memberA1), "Paymaster: maintainer fund empty");
    }

    // -------------------------------------------------------- top-up (fuel)

    function test_fuel_worksWithNoCeloAndNoTank_andPaysForItself() public {
        uint256 fund = pm.maintainerFund();
        UserOperation memory op = _fuelOp(address(desk), 5e6, 90 ether, "1");
        _run(op);
        assertEq(usdt.balanceOf(address(desk)), 95e6);
        assertGt(pm.tankOf(address(desk)), 99.9 ether); // 5 USDT = 100 CELO, less gas
        assertLt(pm.tankOf(address(desk)), 100 ether);
        assertEq(pm.maintainerFund(), fund, "the maintainer only floated it");
        assertEq(usdt.balanceOf(address(pm)), 0);
        assertEq(usdt.allowance(address(pm), address(swap)), 0);
        _assertSolvent(_desks(address(desk)));
    }

    function test_fuel_failedSwap_refundsAndTheMaintainerIsCompensated() public {
        uint256 fund = pm.maintainerFund();
        UserOperation memory op = _fuelOp(address(desk), 5e6, 101 ether, "1"); // impossible minimum
        uint256 taken = _run(op);
        assertEq(usdt.balanceOf(address(desk)), 100e6 - pm.FUEL_FAIL_FEE());
        assertEq(pm.maintainerUsdt(), pm.FUEL_FAIL_FEE());
        assertGe(fund - pm.maintainerFund(), taken);
        assertEq(pm.tankOf(address(desk)), 0);
        vm.prank(maintainer);
        pm.withdrawUsdt(maintainer);
        assertEq(usdt.balanceOf(maintainer), pm.FUEL_FAIL_FEE());
    }

    function test_fuel_failedSwap_tankPaysWhenItCan_noFee() public {
        pm.depositFor{value: 1 ether}(address(desk));
        uint256 fund = pm.maintainerFund();
        _run(_fuelOp(address(desk), 5e6, 101 ether, "1"));
        assertEq(usdt.balanceOf(address(desk)), 100e6, "all of it back");
        assertLt(pm.tankOf(address(desk)), 1 ether);
        assertEq(pm.maintainerFund(), fund);
    }

    function test_fuel_sybilsCannotDrain_everyFailureIsPaidFor() public {
        uint256 fund = pm.maintainerFund();
        uint256 spent;
        for (uint256 i; i < 20; ++i) {
            MockDesk d = new MockDesk();
            usdt.mint(address(d), 2e6);
            spent += _run(_fuelOp(address(d), 2e6, type(uint128).max, bytes32(i)));
        }
        assertEq(pm.maintainerUsdt(), 20 * pm.FUEL_FAIL_FEE());
        assertLe(fund - pm.maintainerFund(), spent + 20 * (pm.POSTOP_GAS() + 100_000) * PRICE);
    }

    function test_fuel_refusals() public {
        _refused(_fuelOp(address(desk), 2e6 - 1, 90 ether, "1"), "Paymaster: top-up too small");
        _refused(_fuelOp(address(desk), 5e6, 0, "1"), "Paymaster: minimum below gas");
        UserOperation memory op = _fuelOp(address(desk), 5e6, 90 ether, "1");
        op.verificationGasLimit = 400_000;
        _refused(op, "Paymaster: verification gas too low");
        op = _fuelOp(address(desk), 5e6, 90 ether, "1");
        op.callGasLimit = 100_001;
        _refused(op, "Paymaster: gas over cap");
        op = _fuelOp(address(desk), 5e6, 90 ether, "1");
        op.callData = _exec(address(usdt));
        _refused(op, "Paymaster: top-up takes no calls");
        _refused(_fuelOp(address(desk), 101e6, 90 ether, "1"), "MockUsdt: insufficient balance");
        desk.setSigns(false);
        _refused(_fuelOp(address(desk), 5e6, 90 ether, "1"), "MockUsdt: bad signature");
    }

    function test_fuel_authorizationIsSingleUse_andOnlyOurs() public {
        _run(_fuelOp(address(desk), 5e6, 90 ether, "1"));
        _refused(_fuelOp(address(desk), 5e6, 90 ether, "1"), "MockUsdt: authorization used");
        vm.prank(attacker);
        vm.expectRevert(bytes("MockUsdt: caller must be the payee"));
        usdt.receiveWithAuthorization(address(desk), address(pm), 5e6, 0, type(uint256).max, "2", hex"00");
    }

    function test_fuel_bundle_cannotOverdrawTheMaintainersFloat() public {
        uint256 one = _cost(_fuelOp(address(desk), 5e6, 90 ether, "1"));
        uint256 fund = pm.maintainerFund();
        vm.prank(maintainer);
        pm.withdrawTo(payable(maintainer), fund - one);
        _validate(_fuelOp(address(desk), 5e6, 90 ether, "1"));
        _refused(_fuelOp(address(desk2), 5e6, 90 ether, "1"), "Paymaster: maintainer fund empty");
    }

    /// The swap is replaceable, but it cannot take a top-up for less than the
    /// signed minimum: the paymaster checks what actually arrived.
    function test_fuel_rogueSwapGetsNothing() public {
        RogueSwap rogue = new RogueSwap(address(usdt));
        vm.deal(address(rogue), 10 ether);
        vm.prank(maintainer);
        pm.setTopUpSwap(address(rogue));
        rogue.set(false, 1 ether); // takes 5 USDT, gives less than the minimum
        _run(_fuelOp(address(desk), 5e6, 90 ether, "1"));
        assertEq(usdt.balanceOf(address(rogue)), 0);
        assertEq(address(rogue).balance, 10 ether);
        assertEq(usdt.balanceOf(address(desk)), 100e6 - pm.FUEL_FAIL_FEE());
        rogue.set(true, 0);
        _run(_fuelOp(address(desk), 5e6, 90 ether, "2"));
        assertEq(usdt.balanceOf(address(desk)), 100e6 - 2 * pm.FUEL_FAIL_FEE());
        _assertSolvent(_desks(address(desk)));
    }

    function test_fuel_postOpRevertedMode_doesNotSwap() public {
        UserOperation memory op = _fuelOp(address(desk), 5e6, 90 ether, "1");
        (bytes memory ctx,) = _validate(op);
        ep.settle(pm, 2, op, ctx, GAS_USED);
        assertEq(usdt.balanceOf(address(desk)), 100e6 - pm.FUEL_FAIL_FEE());
        assertEq(pm.tankOf(address(desk)), 0);
    }

    function test_swapAndTopUpAdmin() public {
        vm.expectRevert(bytes("Paymaster: internal"));
        pm.swapFuel(1, 1);
        vm.expectRevert(bytes("Paymaster: not allowed"));
        pm.initTopUpSwap(address(1)); // once only
        vm.prank(attacker);
        vm.expectRevert(bytes("Paymaster: not owner"));
        pm.setTopUpSwap(address(1));
        vm.prank(maintainer);
        pm.setTopUpSwap(address(0));
        _refused(_fuelOp(address(desk), 5e6, 90 ether, "1"), "Paymaster: top-up off");
    }

    /// The dev chains' swap holds coin to sell: taking a tank back must be paid
    /// for the tank only, not for that stock.
    function test_takeItAllBack_onTheTestSwap_paysForTheTankOnly() public {
        pm.depositFor{value: 3 ether}(sarrafA);
        uint256 had = usdt.balanceOf(sarrafA);
        uint256 all = pm.tankOf(sarrafA);
        vm.startPrank(sarrafA);
        pm.withdraw(payable(address(swap)), type(uint256).max);
        swap.sellCelo(0, sarrafA);
        vm.stopPrank();
        assertEq(usdt.balanceOf(sarrafA) - had, swap.quoteCeloToUsdt(all));
        assertEq(swap.stocked(), address(swap).balance);
    }

    function test_mockSwap_refusesMainnets() public {
        vm.chainId(42220);
        vm.expectRevert(bytes("MockTankSwap: test chains only"));
        new MockTankSwap(usdt, address(pm));
    }
}
