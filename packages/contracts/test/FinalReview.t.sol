// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {ArmBase} from "./ArmBase.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {UserOperation} from "../src/DovizirPaymaster.sol";
import {Test} from "forge-std/Test.sol";
import {ReservePool} from "../src/ReservePool.sol";
import {IouToken} from "../src/IouToken.sol";
import {SarrafRegistry} from "../src/SarrafRegistry.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";

contract ArmFunder is ArmBase {
    function boot() external returns (ReservePool, IouToken, SarrafRegistry, MemberRegistry) {
        setUp();
        // evaluateFor reads the maintainer from the pool's guard.
        ProtocolGuard g =
            new ProtocolGuard(makeAddr("maintainer"), sarrafRegistry, type(uint128).max, type(uint128).max);
        iou.initGuard(address(g));
        pool.initGuard(address(g));
        vm.prank(g.maintainer());
        g.lowerIssuanceFee(0); // amounts here are exact
        return (pool, iou, sarrafRegistry, registry);
    }

    function deposit(address sa, uint256 a) external {
        _deposit(sa, a);
    }

    function usdtBal(address a) external view returns (uint256) {
        return usdt.balanceOf(a);
    }

    function reserves() external view returns (uint256, uint256) {
        return (usdt.balanceOf(address(fund)), fund.totalReserves());
    }
}

contract FRHandler is Test {
    uint256 public migrations;
    uint256 public ownRedeems;
    ReservePool pool;
    IouToken iou;
    SarrafRegistry reg;
    MemberRegistry mr;
    ArmFunder funder;
    address[3] s;
    address[4] m;

    constructor(
        ReservePool p,
        IouToken i,
        SarrafRegistry r,
        MemberRegistry mr_,
        ArmFunder f,
        address[3] memory s_,
        address[4] memory m_
    ) {
        (pool, iou, reg, mr, funder, s, m) = (p, i, r, mr_, f, s_, m_);
    }

    function dep(uint256 i, uint256 a) external {
        funder.deposit(s[i % 3], bound(a, 1, 300_000e6));
    }

    function issue(uint256 i, uint256 j, uint256 a) external {
        address sa = s[i % 3];
        address me = m[j % 4];
        uint256 h = iou.balanceOf(sa, uint256(uint160(sa))); // held, not handed out
        if (h == 0 || !reg.isLive(sa)) return;
        if (mr.sarrafOf(me) == address(0)) {
            (address next, uint64 until) = mr.exitOf(me); // reserved after a move
            if (block.timestamp < until && next != sa) return;
            vm.prank(sa);
            mr.addMember(me);
        }
        if (mr.sarrafOf(me) != sa) return;
        vm.prank(sa);
        pool.issue(me, bound(a, 1, h));
    }

    function redeem(uint256 i, uint256 j, uint256 a) external {
        address sa = s[i % 3];
        address me = m[j % 4];
        uint256 b = iou.balanceOf(me, uint256(uint160(sa)));
        if (b == 0) return;
        a = bound(a, 1, b);
        vm.prank(me);
        pool.redeem(sa, a);
    }

    function redeemOwn(uint256 i, uint256 a) external {
        address sa = s[i % 3];
        uint256 h = iou.balanceOf(sa, uint256(uint160(sa)));
        if (h == 0 || block.timestamp < uint256(pool.lastDepositAt(sa)) + 24 hours) return;
        vm.prank(sa);
        pool.redeem(sa, bound(a, 1, h));
        ++ownRedeems;
    }

    function migrate(uint256 i, uint256 k, uint256 j, uint256 a) external {
        address from = s[i % 3];
        address to = s[k % 3];
        address me = m[j % 4];
        uint256 b = iou.balanceOf(me, uint256(uint160(from)));
        if (b == 0 || from == to || !reg.isLive(to)) return;
        a = bound(a, 1, b);
        vm.prank(to);
        reg.setAccepting(true);
        vm.prank(me);
        pool.migrate(from, to, a);
        ++migrations;
    }

    function evaluate(uint256 i, bool third) external {
        address sa = s[i % 3];
        if (third && reg.isCertified(sa)) {
            vm.prank(makeAddr("maintainer"));
            try reg.evaluateFor(sa) {} catch {}
        } else {
            vm.prank(sa);
            try reg.evaluate() {} catch {}
        }
    }

    function warp(uint256 d) external {
        vm.warp(block.timestamp + bound(d, 1 hours, 4 days));
    }
}

contract FinalReviewInvariant is Test {
    FRHandler h;
    ArmFunder f;
    ReservePool pool;
    IouToken iou;
    SarrafRegistry reg;
    address[3] s;
    address[4] m;

    function setUp() public {
        f = new ArmFunder();
        MemberRegistry mr;
        (pool, iou, reg, mr) = f.boot();
        s = [makeAddr("s0"), makeAddr("s1"), makeAddr("s2")];
        m = [makeAddr("m0"), makeAddr("m1"), makeAddr("m2"), makeAddr("m3")];
        for (uint256 i; i < 3; ++i) f.deposit(s[i], 50_000e6);
        vm.warp(block.timestamp + 7 days);
        for (uint256 i; i < 3; ++i) {
            vm.prank(s[i]);
            Business.evaluate(reg);
        }
        h = new FRHandler(pool, iou, reg, mr, f, s, m);
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 300
    /// forge-config: default.invariant.depth = 200
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_reserveSolvent() public view {
        uint256 b;
        for (uint256 i; i < 3; ++i) {
            uint256 id = uint256(uint160(s[i]));
            assertEq(pool.backingOf(s[i]), pool.outstandingOf(s[i]));
            uint256 held = iou.balanceOf(s[i], id);
            for (uint256 j; j < 4; ++j) held += iou.balanceOf(m[j], id);
            assertEq(held, pool.outstandingOf(s[i]));
            b += pool.backingOf(s[i]);
        }
        assertEq(b, pool.totalDeposits());
        assertEq(f.usdtBal(address(pool)), b);
        (uint256 c, uint256 r) = f.reserves();
        assertEq(c, r);
    }

    function afterInvariant() public {
        emit log_named_uint("migrations", h.migrations());
        emit log_named_uint("own redeems", h.ownRedeems());
    }

    /// Regression: a funded third party used to decertify a fully backed sarraf
    /// (floor is SPOT, evaluateFor was open). Its call now reverts.
    function test_regression_whaleCannotDecertifyHonestSarraf() public {
        vm.warp(block.timestamp + 24 hours);
        address whale = makeAddr("whale");
        f.deposit(whale, 2_000_000e6);
        vm.prank(whale);
        vm.expectRevert("SarrafRegistry: not maintainer");
        reg.evaluateFor(s[0]);
        assertTrue(reg.isCertified(s[0]));
        assertEq(reg.lowStreak(s[0]), 0);
    }
}

/// Accepted: a decertified desk is neither certified nor a
/// member, so the paymaster refuses even its own evaluate / redeem.
contract FinalReviewDesk is Test {
    function test_decertifiedDeskLosesSponsorship() public {
        vm.warp(1_800_000_000);
        address maintainer = makeAddr("maintainer");
        DeployV1 d = new DeployV1();
        MockUsdt usdt = new MockUsdt();
        DeployV1.V1 memory v = d.deploy(address(d), maintainer, address(usdt));
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0); // amounts here are exact
        // Plain-key actors can never register words: assumed (HoldingLimit.t.sol tests the limit).
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));
        address desk = makeAddr("desk");
        usdt.mint(desk, 5_000e6);
        vm.startPrank(desk);
        usdt.approve(address(v.pool), 5_000e6);
        v.pool.deposit(5_000e6);
        vm.warp(block.timestamp + 7 days);
        Business.evaluate(v.sarrafRegistry);
        vm.stopPrank();

        UserOperation memory op;
        op.sender = desk;
        op.verificationGasLimit = 100_000;
        op.paymasterAndData = abi.encodePacked(address(v.paymaster), uint48(block.timestamp + 10 minutes));
        op.callData = abi.encodeWithSelector(
            bytes4(0xb61d27f6), address(v.sarrafRegistry), uint256(0), abi.encodeWithSignature("evaluate()")
        );
        vm.prank(v.entryPoint);
        v.paymaster.validatePaymasterUserOp(op, bytes32(0), 0); // certified: sponsored

        // The minimum is raised above the desk's backing; 60 days' notice.
        vm.prank(maintainer);
        v.sarrafRegistry.setFloor(50_000e6);
        vm.warp(block.timestamp + 60 days);
        vm.startPrank(maintainer);
        for (uint256 k; k < 3; ++k) {
            v.sarrafRegistry.evaluateFor(desk);
            vm.warp(block.timestamp + 24 hours);
        }
        vm.stopPrank();

        vm.prank(v.entryPoint);
        vm.expectRevert(bytes("Paymaster: not a member"));
        v.paymaster.validatePaymasterUserOp(op, bytes32(0), 1); // its tank is empty
    }
}
