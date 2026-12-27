// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AuthLib} from "dovizir-acceptance/AuthLib.sol";
import {MockUsdt} from "../../src/MockUsdt.sol";
import {RedTeamBase} from "./RedTeamBase.sol";

interface ITetherAdmin {
    function owner() external view returns (address);
    function addToBlockedList(address) external;
    function destroyBlockedFunds(address) external;
    function upgradeTo(address) external;
}

/// What a hostile Tether upgrade can do: move any balance, no allowance.
contract DrainImpl {
    function seize(address from, address to) external {
        assembly {
            // OZ ERC20Upgradeable `_balances` is at slot 51.
            mstore(0, from)
            mstore(32, 51)
            let a := keccak256(0, 64)
            mstore(0, to)
            let b := keccak256(0, 64)
            sstore(b, add(sload(b), sload(a)))
            sstore(a, 0)
        }
    }
}

/// ERC-1271 wallet that approves every signature.
contract Yes1271 {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }
}

/// Each test PASSES by demonstrating the behaviour named in it.
contract RedTeamFindingsTest is RedTeamBase {
    address internal sarraf = makeAddr("rt.sarraf");
    address internal member = makeAddr("rt.member");

    function setUp() public {
        _deployStack();
        _certify(sarraf, 100_000e6);
    }

    // ------------------------------------------------- what the caps do not do

    /// deposit() has no cap: the pooled reserve (what a pool bug or a Tether
    /// action would take) is unbounded, and v1 deploys with no other cap either.
    function test_F1_reserveIsUncapped() public {
        address anyone = makeAddr("anyone");
        _deposit(anyone, 50_000_000e6);
        assertEq(usdt.balanceOf(address(v.pool)), 50_100_000e6);
        assertEq(v.guard.defaultSarrafCap(), type(uint256).max); // v1: no cap at all
        assertEq(v.guard.defaultWalletCap(), type(uint256).max);
    }

    /// The F2 findings apply only if the maintainer sets a wallet cap (v1
    /// deploys with none), so they set one first.
    function _setWalletCap() internal {
        vm.prank(maintainer);
        v.guard.setDefaultWalletCap(2_000e6);
    }

    /// The wallet cap is per address: transfers need no membership.
    function test_F2_walletCap_splitAcrossAddresses() public {
        _setWalletCap();
        address person = makeAddr("person");
        _deposit(sarraf, 20_000e6);
        for (uint256 i; i < 10; ++i) {
            _issueTo(sarraf, person, 2_000e6);
            vm.prank(person);
            v.iou.safeTransferFrom(person, address(uint160(0xBEEF00 + i)), _tid(sarraf), 2_000e6, "");
        }
        uint256 held;
        for (uint256 i; i < 10; ++i) {
            held += v.iou.totalBalanceOf(address(uint160(0xBEEF00 + i)));
        }
        assertEq(held, 20_000e6);
    }

    /// $1,000 locked for 7 days buys a sticky, cap-exempt "sarraf" address; the
    /// capital comes back (minus 0.9%) and the exemption stays.
    function test_F2_walletCap_exemptionCostsFortyFiveDollars() public {
        _deployStack(); // young pool: entry is $5k
        _setWalletCap();
        address x = makeAddr("x");
        _certify(x, 5_000e6);
        _issueTo(x, x, 5_000e6);
        vm.prank(x);
        v.pool.redeem(x, 5_000e6);
        assertEq(usdt.balanceOf(x), 4_955e6);
        assertTrue(v.sarrafRegistry.isCertified(x));
        _certify(sarraf, 50_000e6);
        _issueTo(sarraf, member, 2_000e6);
        vm.prank(member);
        v.iou.safeTransferFrom(member, x, _tid(sarraf), 2_000e6, "");
        _issueTo(sarraf, member, 2_000e6);
        vm.prank(member);
        v.iou.safeTransferFrom(member, x, _tid(sarraf), 2_000e6, "");
        assertEq(v.iou.totalBalanceOf(x), 4_000e6, "over the wallet cap");
    }

    // ------------------------------------------------------- pause / maintainer

    /// The whole of the maintainer's reach over user money.
    function test_F3_maintainer_pauseDutyCycle_andCapFreeze() public {
        _issueTo(sarraf, member, 2_000e6);

        // pause: blocks every exit for 72h, again after a 7-day cooldown.
        vm.prank(maintainer);
        v.guard.pause();
        vm.prank(member);
        vm.expectRevert(bytes("Guard: paused"));
        v.pool.redeem(sarraf, 1e6);
        vm.warp(vm.getBlockTimestamp() + 72 hours);
        vm.prank(maintainer);
        vm.expectRevert(bytes("Guard: cooldown"));
        v.guard.pause();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(maintainer);
        v.guard.pause();
        vm.warp(vm.getBlockTimestamp() + 72 hours);

        // cap = 1: no transfers or issuance, indefinitely. Redeem still works.
        vm.startPrank(maintainer);
        v.guard.setDefaultWalletCap(1);
        v.guard.setDefaultSarrafCap(1);
        vm.stopPrank();
        vm.prank(member);
        vm.expectRevert(bytes("Guard: wallet cap"));
        v.iou.safeTransferFrom(member, makeAddr("shop"), _tid(sarraf), 2e6, "");
        vm.prank(sarraf);
        vm.expectRevert(bytes("Guard: wallet cap"));
        v.pool.issue(member, 1);
        _fund(sarraf, 1);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 1);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        v.pool.deposit(1);
        vm.stopPrank();
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6);
    }

    /// FeeTreasury proposals never expire. A ladder proposed long before (even
    /// while the fund is empty) is a standing, instant drain of all future fees.
    function test_F4_staleTreasuryProposals_defeatTimelock() public {
        address thief = makeAddr("thief");
        vm.startPrank(maintainer);
        for (uint256 i; i < 40; ++i) {
            v.treasury.propose(thief, uint96(1 << i), "ops");
        }
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 365 days);
        _issueTo(sarraf, member, 2_000e6);
        vm.prank(member);
        v.pool.redeem(sarraf, 2_000e6); // fee lands NOW

        uint256 r = v.fund.totalReserves();
        for (uint256 i; i < 40; ++i) {
            if (r & (1 << i) != 0) v.treasury.execute(i); // same block, no notice
        }
        assertEq(usdt.balanceOf(thief), 18e6);
        assertEq(v.fund.totalReserves(), 0);
    }

    // ------------------------------------------------------------------- grief

    /// A decertified tranche can be migrated into any accepting sarraf, filling
    /// its issuance cap at no fee until that sarraf stops accepting.
    function test_F5_migrate_consumesTargetSarrafCap() public {
        address b = makeAddr("rt.sarrafB");
        _certify(b, 30_000e6);
        vm.startPrank(b);
        v.sarrafRegistry.setAccepting(true);
        vm.stopPrank();
        vm.prank(maintainer);
        v.guard.setSarrafCap(b, 32_000e6); // its own 30k + room for 2k

        _issueTo(sarraf, member, 2_000e6);
        vm.warp(vm.getBlockTimestamp() + 1 days); // its own redeem lock
        uint256 held = v.iou.balanceOf(sarraf, _tid(sarraf));
        vm.prank(sarraf);
        v.pool.redeem(sarraf, held);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        for (uint256 i; i < 3; ++i) {
            vm.warp(vm.getBlockTimestamp() + 1 days);
            vm.prank(maintainer);
            v.sarrafRegistry.evaluateFor(sarraf);
        }
        assertFalse(v.sarrafRegistry.isCertified(sarraf));

        vm.prank(member);
        v.pool.migrate(sarraf, b, 2_000e6);
        _fund(b, 1);
        vm.startPrank(b);
        usdt.approve(address(v.pool), 1);
        vm.expectRevert(bytes("Guard: sarraf cap"));
        v.pool.deposit(1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------- stuck funds

    /// No sweep anywhere: stray USDT and IOUs sent to the fund are permanent.
    function test_F6_strayTransfers_lockedForever() public {
        _issueTo(sarraf, member, 2_000e6);
        vm.prank(member);
        v.iou.safeTransferFrom(member, address(v.fund), _tid(sarraf), 2_000e6, "");
        assertEq(v.pool.outstandingOf(sarraf), 100_000e6); // the fund's 2k can never leave

        _fund(address(this), 5e6);
        usdt.transfer(address(v.pool), 5e6);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(sarraf);
        vm.expectRevert(bytes("IouToken: burn exceeds balance"));
        v.pool.redeem(sarraf, 98_000e6 + 1);
    }

    // ------------------------------------------------- IOU authorizations

    /// EOA signatures only: an ERC-1271 wallet (every Coinbase Smart Wallet
    /// member) cannot use transferWithAuthorization. It can still safeTransfer.
    function test_I1_noERC1271_authorizations() public {
        Yes1271 w = new Yes1271();
        _issueTo(sarraf, address(w), 100e6);
        uint256 id = _tid(sarraf);
        vm.expectRevert(bytes("IouToken: invalid signer")); // wallet is never asked
        v.iou.transferWithAuthorization(address(w), member, id, 1, 0, type(uint256).max, bytes32(0), new bytes(65));
    }

    /// Signatures bind to chain id and token: no replay elsewhere.
    function test_control_authorization_noCrossDomainReplay() public {
        (address a, uint256 k) = makeAddrAndKey("rt.signer");
        _issueTo(sarraf, a, 100e6);
        uint256 id = _tid(sarraf);
        bytes32 d = AuthLib.transferAuthDigest(address(v.iou), a, member, id, 1e6, 0, type(uint256).max, bytes32(0));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(k, d);
        vm.chainId(1);
        vm.expectRevert(bytes("IouToken: invalid signature"));
        v.iou
            .transferWithAuthorization(a, member, id, 1e6, 0, type(uint256).max, bytes32(0), abi.encodePacked(r, s, vv));
    }

    // ------------------------------------------------- Tether (fork only)

    /// Tether's owner (a 3-of-6 multisig) can burn the whole pool.
    function test_X1_fork_tetherDestroysPool_totalLoss() public {
        vm.skip(!forked);
        _issueTo(sarraf, member, 2_000e6);
        ITetherAdmin t = ITetherAdmin(TETHER);
        vm.startPrank(t.owner());
        t.addToBlockedList(address(v.pool));
        t.destroyBlockedFunds(address(v.pool));
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(v.pool)), 0);
        assertEq(v.pool.totalDeposits(), 100_000e6, "books still claim it");
        vm.prank(member);
        vm.expectRevert();
        v.pool.redeem(sarraf, 1e6);
    }

    /// Tether's proxy admin can replace the token logic.
    function test_X2_fork_tetherUpgrade_drainsPool() public {
        vm.skip(!forked);
        address admin = address(
            uint160(uint256(vm.load(TETHER, 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103)))
        );
        DrainImpl impl = new DrainImpl();
        vm.prank(admin);
        ITetherAdmin(TETHER).upgradeTo(address(impl));
        address thief = makeAddr("thief");
        DrainImpl(TETHER).seize(address(v.pool), thief);
        // balanceOf no longer exists on the drain impl; read the slot.
        assertEq(uint256(vm.load(TETHER, keccak256(abi.encode(thief, uint256(51))))), 100_000e6);
    }

    /// deposit() credits the requested amount, not the amount received: if an
    /// upgrade ever added a transfer fee the pool would be insolvent at once.
    function test_X3_mock_feeOnTransferUpgrade_insolvency() public {
        vm.skip(forked);
        uint256 amt = 10_000e6;
        address depositor = makeAddr("depositor"); // a deposit mints to its sender
        _fund(depositor, amt);
        vm.prank(depositor);
        usdt.approve(address(v.pool), amt);
        vm.mockCall(
            address(usdt),
            abi.encodeWithSelector(MockUsdt.transferFrom.selector, depositor, address(v.pool), amt),
            abi.encode(true) // "succeeds" while delivering nothing: a 100% fee
        );
        vm.prank(depositor);
        v.pool.deposit(amt);
        assertGt(v.pool.totalDeposits(), usdt.balanceOf(address(v.pool)));
    }
}
