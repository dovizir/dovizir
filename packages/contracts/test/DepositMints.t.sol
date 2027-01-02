// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {AuthLib} from "dovizir-acceptance/AuthLib.sol";
import {RedTeamBase} from "./redteam/RedTeamBase.sol";

/// "There is no backing separate from hawala, and no hawala without an owner":
/// deposit mints the sarraf's own tranche to the sarraf; it leaves that wallet
/// only while the sarraf is certified and only to its members, on every path.
/// Runs on the exact DeployV1 stack.
contract DepositMintsTest is RedTeamBase {
    uint256 internal constant A = 100_000e6;

    address internal sarraf;
    uint256 internal sarrafPk;
    address internal rival = makeAddr("rival");
    address internal member = makeAddr("member");
    address internal puppet = makeAddr("puppet");
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        vm.warp(1_800_000_000);
        _deployStack();
        (sarraf, sarrafPk) = makeAddrAndKey("sarraf");
    }

    // ---------------------------------------------------------------- helpers

    function _held(address who) internal view returns (uint256) {
        return v.iou.balanceOf(who, _tid(sarraf));
    }

    function _certified() internal {
        _certify(sarraf, A);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
    }

    function _auth(address to, uint256 amount, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 d = AuthLib.transferAuthDigest(address(v.iou), sarraf, to, _tid(sarraf), amount, 0, type(uint256).max, nonce);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(sarrafPk, d);
        return abi.encodePacked(r, s, vv);
    }

    /// Every way the sarraf's own tranche could leave its wallet; all revert.
    function _assertStuck(address to, bytes memory reason) internal {
        uint256 id = _tid(sarraf);
        uint256 before = _held(sarraf);
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amts = new uint256[](1);
        ids[0] = id;
        amts[0] = 1;

        vm.startPrank(sarraf);
        vm.expectRevert(reason);
        v.pool.issue(to, 1);
        vm.expectRevert(reason);
        v.iou.safeTransferFrom(sarraf, to, id, 1, "");
        vm.expectRevert(reason);
        v.iou.safeBatchTransferFrom(sarraf, to, ids, amts, "");
        v.iou.setApprovalForAll(stranger, true);
        vm.stopPrank();

        vm.startPrank(stranger); // an approved operator
        vm.expectRevert(reason);
        v.iou.safeTransferFrom(sarraf, to, id, 1, "");
        vm.expectRevert(reason);
        v.iou.safeBatchTransferFrom(sarraf, to, ids, amts, "");
        bytes memory sig = _auth(to, 1, "n"); // relayed authorization
        vm.expectRevert(reason);
        v.iou.transferWithAuthorization(sarraf, to, id, 1, 0, type(uint256).max, "n", sig);
        vm.expectRevert("IouToken: not authorized");
        v.iou.handOut(sarraf, to, 1);
        vm.stopPrank();

        assertEq(_held(sarraf), before);
    }

    // ---------------------------------------------------------------- deposit

    function test_depositMintsOwnTrancheToSarraf_beforeCertification() public {
        _deposit(sarraf, A);
        assertEq(_held(sarraf), A);
        assertEq(v.pool.backingOf(sarraf), A);
        assertEq(v.pool.outstandingOf(sarraf), A);
        assertEq(v.pool.totalDeposits(), A);
    }

    function test_noWithdrawPathExists() public {
        _deposit(sarraf, A);
        vm.startPrank(sarraf);
        (bool ok,) = address(v.pool).call(abi.encodeWithSignature("withdrawExcess(uint256)", 1));
        assertFalse(ok);
        (ok,) = address(v.pool).call(abi.encodeWithSignature("withdrawableExcessOf(address)", sarraf));
        assertFalse(ok);
        vm.stopPrank();
    }

    function testFuzz_depositAndRedeem_oneNumber(uint256 d, uint256 r) public {
        d = bound(d, 1, 1_000_000e6);
        r = bound(r, 1, d);
        _deposit(sarraf, d);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(sarraf);
        v.pool.redeem(sarraf, r);
        assertEq(v.pool.backingOf(sarraf), d - r);
        assertEq(v.pool.outstandingOf(sarraf), d - r);
        assertEq(_held(sarraf), d - r);
        assertEq(usdt.balanceOf(address(v.pool)), d - r);
    }

    // --------------------------------------------------------------- hand-out

    function test_uncertified_cannotHandItsTrancheToANonMemberByAnyPath() public {
        _deposit(sarraf, A);
        _assertStuck(puppet, "ReservePool: not your member");
    }

    function test_certified_onlyToItsOwnMembers_onEveryPath() public {
        _certified();
        _assertStuck(stranger, "ReservePool: not your member");
        _certify(rival, A);
        vm.prank(rival);
        v.memberRegistry.addMember(puppet);
        _assertStuck(puppet, "ReservePool: not your member");

        uint256 id = _tid(sarraf);
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amts = new uint256[](1);
        ids[0] = id;
        amts[0] = 1e6;
        vm.startPrank(sarraf);
        v.pool.issue(member, 1e6);
        v.iou.safeTransferFrom(sarraf, member, id, 1e6, "");
        v.iou.safeBatchTransferFrom(sarraf, member, ids, amts, "");
        vm.stopPrank();
        v.iou.transferWithAuthorization(sarraf, member, id, 1e6, 0, type(uint256).max, "m", _auth(member, 1e6, "m"));
        assertEq(_held(member), 4e6);
        assertEq(v.pool.outstandingOf(sarraf), A, "handing out mints nothing");
    }

    function test_decertified_stillHandsOutToItsMembersOnly() public {
        _certified();
        vm.warp(vm.getBlockTimestamp() + 1 days); // its own redeem lock
        uint256 extra = _held(sarraf) - 1_000e6;
        vm.prank(sarraf);
        v.pool.redeem(sarraf, extra);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        for (uint256 i; i < 3; ++i) {
            vm.warp(vm.getBlockTimestamp() + 1 days);
            vm.prank(sarraf);
            Business.evaluate(v.sarrafRegistry);
        }
        assertFalse(v.sarrafRegistry.isCertified(sarraf));
        _assertStuck(stranger, "ReservePool: not your member");
        vm.prank(sarraf);
        v.pool.issue(member, 1e6);
        assertEq(_held(member), 1e6);
    }

    function test_holdersTransferFreely_andReturnedHawalaStaysWithSarraf() public {
        _certified();
        uint256 id = _tid(sarraf);
        vm.prank(sarraf);
        v.pool.issue(member, 10e6);
        vm.prank(member);
        v.iou.safeTransferFrom(member, stranger, id, 10e6, ""); // non-member holder
        vm.prank(stranger);
        v.iou.safeTransferFrom(stranger, sarraf, id, 10e6, ""); // cash-out
        assertEq(_held(sarraf), A);
        assertEq(v.pool.backingOf(sarraf), A);
        vm.prank(sarraf);
        v.pool.issue(member, A); // hand it out again
        assertEq(_held(member), A);
    }

    // ------------------------------------------------------------- the 24h wait

    function test_ownRedeemWaits24hAfterLastDeposit_includingReturnedHawala() public {
        _certified(); // deposited 7 days ago
        _deposit(sarraf, 1e6);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: deposit locked");
        v.pool.redeem(sarraf, 1e6);
        vm.warp(vm.getBlockTimestamp() + 24 hours - 1);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: deposit locked");
        v.pool.redeem(sarraf, 1e6);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(sarraf);
        v.pool.redeem(sarraf, A);
        assertEq(_held(sarraf), 1e6);
    }

    function test_uncertified_cannotSkipTheWaitByMigratingItsOwnTranche() public {
        _certify(rival, A);
        vm.prank(rival);
        v.sarrafRegistry.setAccepting(true);
        _deposit(sarraf, A);
        vm.prank(sarraf);
        vm.expectRevert("ReservePool: own tranche");
        v.pool.migrate(sarraf, rival, A);
    }

    /// Residual, stated in SECURITY.md: a CERTIFIED sarraf can hand fresh
    /// hawala to a member it controls, who redeems at once. It costs the same
    /// 0.2% as any redemption, and needs a certification held for 7 days.
    function test_residual_certifiedSarrafCanRedeemThroughAMember() public {
        _certified();
        _deposit(sarraf, A);
        vm.prank(sarraf);
        v.pool.issue(member, A);
        vm.prank(member);
        v.pool.redeem(sarraf, A);
        assertEq(usdt.balanceOf(member), A - (A * 20) / 10_000);
    }

    // ----------------------------------------------------------- guard rails

    function test_walletCapNeverBlocksADeposit_butStillBindsHandOut() public {
        vm.prank(maintainer);
        v.guard.setDefaultWalletCap(10e6);
        _deposit(sarraf, A); // uncertified, far above the cap
        assertEq(_held(sarraf), A);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.startPrank(sarraf);
        Business.evaluate(v.sarrafRegistry);
        v.memberRegistry.addMember(member);
        vm.expectRevert("Guard: wallet cap");
        v.pool.issue(member, 10e6 + 1);
        v.pool.issue(member, 10e6);
        vm.stopPrank();
    }

    function test_sarrafCapBindsAtDeposit() public {
        vm.prank(maintainer);
        v.guard.setDefaultSarrafCap(A);
        _deposit(sarraf, A);
        _fund(sarraf, 1);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1);
        vm.expectRevert("Guard: sarraf cap");
        v.pool.deposit(1);
        vm.stopPrank();
    }

    function test_pauseBlocksDepositAndHandOut() public {
        _certified();
        vm.prank(maintainer);
        v.guard.pause();
        _fund(sarraf, 1e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1e6);
        vm.expectRevert("Guard: paused");
        v.pool.deposit(1e6);
        vm.expectRevert("Guard: paused");
        v.pool.issue(member, 1e6);
        vm.stopPrank();
    }
}
