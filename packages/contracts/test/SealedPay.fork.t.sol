// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {Business} from "./Business.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {SealedPay} from "../src/SealedPay.sol";

interface ICbf {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
}

interface ICba {
    function addOwnerAddress(address a) external;
    function execute(address target, uint256 value, bytes calldata data) external payable;
}

/// A recipient that may hold any amount and uses up whatever gas it is given.
contract BurnsGas {
    function isOwnerAddress(address) external pure returns (bool) {
        return true;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        while (true) {}
        return 0;
    }
}

/// {SealedPay}'s return, by itself.
contract ReturnOnly is SealedPay {
    constructor(SealedPay p) SealedPay(p.iou(), p.members(), p.sarrafs(), p.maintainer(), p.opener()) {}

    function giveBack(bytes32 key, address payer, uint256 id, uint256 amount, bytes32 seal) external {
        _giveBack(key, payer, id, amount, seal);
    }
}

/// What a delivery and a return need, against {SealedPay.DELIVER_GAS} and the
/// call gas the paymaster allows a sponsored step: real Coinbase Smart Wallets
/// on a fork of Celo, every account and slot cold, accounts that hold nothing,
/// and 1,000 or more (so the recovery words are asked for).
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org \
///     forge test --match-contract SealedPayForkTest -vv
contract SealedPayForkTest is Test {
    ICbf constant FACTORY = ICbf(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    address constant ENTRYPOINT = 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789;
    bytes32 constant IMPLEMENTATION = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 constant AMOUNT = 1_500e6;
    bytes32 constant SALT = keccak256("salt");
    uint256 constant WORDS = 0xB0B;

    bool internal forked;
    DeployV1.V1 internal v;
    SealedPay internal pay;
    MockUsdt internal usdt;
    address internal maintainer = makeAddr("maintainer");
    address internal opener;
    address internal desk;
    address internal payer;
    address internal payee; // has words, never held any hawala
    address internal noWords; // may not hold AMOUNT
    address internal burner;
    uint256 internal tid;
    bytes32 internal seal; // of the payment to payee

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forked = true;
        usdt = new MockUsdt();
        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        pay = v.sealedPay;
        desk = _account(1, true);
        payer = _account(2, true);
        payee = _account(3, true);
        noWords = _account(4, false);
        opener = _account(5, false);
        burner = address(new BurnsGas());
        _register(burner);
        vm.startPrank(maintainer);
        pay.setOpener(opener);
        // A cap of its own costs one more read than the default alone.
        v.guard.setDefaultWalletCap(1_000_000e6);
        vm.stopPrank();
        usdt.mint(desk, 100_000e6);
        vm.startPrank(desk);
        usdt.approve(address(v.pool), type(uint256).max);
        v.pool.deposit(100_000e6);
        vm.warp(block.timestamp + 7 days);
        Business.evaluate(v.sarrafRegistry);
        v.memberRegistry.addMember(payer);
        v.pool.issue(payer, 3 * AMOUNT);
        vm.stopPrank();
        tid = uint256(uint160(desk));
        // The payer's account is empty once it has paid these.
        seal = _pay(payee);
        _pay(noWords);
        _pay(burner);
        assertEq(v.iou.totalBalanceOf(payer), 0);
    }

    function _account(uint256 n, bool words) internal returns (address a) {
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(bytes32(n), bytes32(uint256(2)));
        a = FACTORY.createAccount(owners, 146);
        if (!words) return a;
        vm.prank(a);
        ICba(a).addOwnerAddress(vm.addr(WORDS));
        _register(a);
    }

    function _register(address a) internal {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(WORDS, v.recoveryModule.backupDigest(a, 1));
        vm.prank(a);
        v.recoveryModule.setBackupKey(1, vm.addr(WORDS), abi.encodePacked(r, s, vv));
    }

    function _pay(address to) internal returns (bytes32 s) {
        s = pay.sealOf(payer, tid, AMOUNT, to, SALT);
        vm.prank(payer);
        v.iou.safeTransferFrom(payer, address(pay), tid, AMOUNT, abi.encode(s));
    }

    function _cool() internal {
        address[12] memory all = [
            address(v.iou), address(v.guard), address(v.sarrafRegistry), address(v.recoveryModule),
            address(v.memberRegistry), address(pay), opener, payer, payee, noWords, burner,
            address(uint160(uint256(vm.load(payee, IMPLEMENTATION))))
        ];
        for (uint256 i; i < all.length; ++i) vm.cool(all[i]);
    }

    /// The least gas `data` from `from` to `to` needs, everything cold.
    function _least(address from, address to, bytes memory data) internal returns (uint256 hi) {
        uint256 lo = 20_000;
        hi = 1_000_000;
        while (hi - lo > 50) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            _cool();
            vm.prank(from);
            (bool ok,) = to.call{gas: mid}(data);
            vm.revertToState(snap);
            (lo, hi) = ok ? (lo, mid) : (mid, hi);
        }
    }

    function _spare(string memory what, uint256 needs, uint256 gets) internal pure {
        console2.log(what, needs, "of", gets);
        assertGe(gets * 100, needs * 130, "under 30% to spare");
    }

    function _open(address to) internal view returns (bytes memory) {
        return _step(abi.encodeCall(pay.open, (payer, tid, AMOUNT, to, SALT)));
    }

    /// As the EntryPoint calls the server's account.
    function _step(bytes memory data) internal view returns (bytes memory) {
        return abi.encodeCall(ICba.execute, (address(pay), 0, data));
    }

    function test_fork_gasOfADeliveryAndAReturn() public {
        if (!forked) return vm.skip(true);
        uint256 most = v.paymaster.SECURITY_CALL_GAS();
        _spare(
            "a delivery needs",
            _least(
                address(pay), address(v.iou),
                abi.encodeCall(v.iou.safeTransferFrom, (address(pay), payee, tid, AMOUNT, ""))
            ),
            pay.DELIVER_GAS()
        );
        _spare("an opening, as a step", _least(ENTRYPOINT, opener, _open(payee)), most);
        bytes memory refund = abi.encodeCall(pay.refund, (payer, tid, AMOUNT, seal));
        _spare("a return, as a step", _least(ENTRYPOINT, opener, _step(refund)), most);

        vm.etch(address(pay), address(new ReturnOnly(pay)).code);
        bytes32 key = pay.keyOf(payer, tid, AMOUNT, seal);
        console2.log(
            "a return after a failed delivery",
            _least(opener, address(pay), abi.encodeCall(ReturnOnly.giveBack, (key, payer, tid, AMOUNT, seal)))
        );
    }

    /// With what the paymaster allows a step: delivered, or refused and returned
    /// in the same transaction. Also (just) when the recipient used up all the
    /// delivery's gas; if that ever stops fitting, the payment goes on waiting.
    function test_fork_deliveredOrReturnedInOneStep() public {
        if (!forked) return vm.skip(true);
        uint256 most = v.paymaster.SECURITY_CALL_GAS();
        address[3] memory to = [payee, noWords, burner];
        string[3] memory what = ["delivered, used", "refused and returned, used", "gas used up, returned, used"];
        for (uint256 i; i < 3; ++i) {
            uint256 snap = vm.snapshotState();
            _cool();
            vm.prank(ENTRYPOINT);
            uint256 g = gasleft();
            (bool ok,) = opener.call{gas: most}(_open(to[i]));
            console2.log(what[i], g - gasleft(), ok ? "done" : "undone");
            if (i < 2) assertTrue(ok, "does not fit");
            address has = !ok ? address(pay) : i == 0 ? payee : payer;
            assertEq(v.iou.totalBalanceOf(has), ok ? AMOUNT : 3 * AMOUNT);
            vm.revertToState(snap);
        }
    }
}
