// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ArmBase} from "./ArmBase.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {ReservePool} from "../src/ReservePool.sol";
import {IouToken} from "../src/IouToken.sol";

/// Stands in for the ProtocolGuard so the pool's arithmetic can be driven at
/// any rate, including one far above the real guard's 10 bps ceiling.
contract RateGuard {
    uint256 public immutable issuanceFeeBps;

    constructor(uint256 bps) {
        issuanceFeeBps = bps;
    }

    function checkIssue(address, uint256) external pure {}
    function checkRedeem() external pure {}
}

contract FeeHandler is Test {
    MockUsdt internal usdt;
    IouToken internal iou;
    ReservePool internal pool;
    address[2] internal sarrafs;
    address[2] internal members;
    uint256 public ghostFees;
    uint256 public ghostIssued;

    constructor(MockUsdt u, IouToken i, ReservePool p, address[2] memory s, address[2] memory m) {
        (usdt, iou, pool, sarrafs, members) = (u, i, p, s, m);
        ghostIssued = p.totalIssued(); // setUp's certification deposits
    }

    function opDeposit(uint256 who, uint256 amount) external {
        address s = sarrafs[who % 2];
        amount = bound(amount, 1e4, 5_000_000e6);
        uint256 fee = pool.issuanceFee(s, amount);
        usdt.mint(s, amount);
        vm.startPrank(s);
        usdt.approve(address(pool), amount);
        pool.deposit(amount);
        vm.stopPrank();
        ghostFees += fee;
        ghostIssued += amount - fee;
    }

    function opIssue(uint256 who, uint256 amount, bool everything) external {
        address s = sarrafs[who % 2];
        uint256 held = iou.balanceOf(s, uint256(uint160(s)));
        if (held == 0) return;
        amount = everything ? held : bound(amount, 1, held);
        vm.prank(s);
        pool.issue(members[who % 2], amount);
    }

    function opRedeem(uint256 who, uint256 amount) external {
        uint256 i = who % 2;
        uint256 bal = iou.balanceOf(members[i], uint256(uint160(sarrafs[i])));
        if (bal == 0) return;
        vm.prank(members[i]);
        pool.redeem(sarrafs[i], bound(amount, 1, bal));
    }

    function opRedeemOwn(uint256 who, uint256 amount) external {
        address s = sarrafs[who % 2];
        uint256 held = iou.balanceOf(s, uint256(uint160(s)));
        if (held == 0 || block.timestamp < pool.lastDepositAt(s) + pool.REDEEM_LOCK()) return;
        vm.prank(s);
        pool.redeem(s, bound(amount, 1, held));
    }

    function opWarp(uint256 delta) external {
        vm.warp(block.timestamp + bound(delta, 1 hours, 30 days));
    }
}

/// Solvency with the issuance fee on: the pool holds exactly its backing, the
/// backing EQUALS the hawala supply, and every fee is in the treasury.
abstract contract FeeSolvencyBase is ArmBase {
    FeeHandler internal handler;
    address internal treasury = makeAddr("treasury");

    function _rate() internal pure virtual returns (uint256);

    function setUp() public override {
        super.setUp();
        pool.initGuard(address(new RateGuard(_rate())));
        pool.initFeeTreasury(treasury);
        _certify(sarrafA);
        _certify(sarrafB);
        _addMember(sarrafA, memberA1);
        _addMember(sarrafB, memberA2);
        handler = new FeeHandler(usdt, iou, pool, [sarrafA, sarrafB], [memberA1, memberA2]);
        targetContract(address(handler));
    }

    function _supply(address s, address m) internal view returns (uint256) {
        return iou.balanceOf(s, _id(s)) + iou.balanceOf(m, _id(s));
    }

    function invariant_solvent() public view {
        uint256 backing = pool.backingOf(sarrafA) + pool.backingOf(sarrafB);
        assertEq(pool.totalDeposits(), backing);
        assertEq(usdt.balanceOf(address(pool)), backing, "pool cash == backing");
        assertEq(pool.backingOf(sarrafA), _supply(sarrafA, memberA1));
        assertEq(pool.backingOf(sarrafB), _supply(sarrafB, memberA2));
    }

    function invariant_feesAllInTreasury() public view {
        assertEq(usdt.balanceOf(treasury), handler.ghostFees());
        if (_rate() == 0) assertEq(handler.ghostFees(), 0);
    }

    function invariant_volumeAndLatch() public view {
        assertEq(pool.totalIssued(), handler.ghostIssued());
        assertEq(pool.feeActivatedAt() != 0, pool.totalIssued() > 10_000_000e6);
    }
}

contract FeeSolvency0BpsInvariantTest is FeeSolvencyBase {
    function _rate() internal pure override returns (uint256) {
        return 0;
    }
}

contract FeeSolvency10BpsInvariantTest is FeeSolvencyBase {
    function _rate() internal pure override returns (uint256) {
        return 10;
    }
}

contract FeeSolvency50BpsInvariantTest is FeeSolvencyBase {
    function _rate() internal pure override returns (uint256) {
        return 50;
    }
}
