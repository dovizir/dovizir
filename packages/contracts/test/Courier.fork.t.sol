// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {DeployCourier} from "../script/DeployCourier.s.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {CourierRelay} from "../src/CourierRelay.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {IouToken} from "../src/IouToken.sol";

interface IEP6 {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
    function balanceOf(address) external view returns (uint256);
    function getNonce(address sender, uint192 key) external view returns (uint256);
}

interface ICbFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
    function getAddress(bytes[] calldata owners, uint256 nonce) external view returns (address);
}

interface ICbAccount {
    function replaySafeHash(bytes32 hash) external view returns (bytes32);
}

/// Courier mode end to end on a Celo mainnet fork: the REAL EntryPoint v0.6 and
/// Coinbase Smart Wallet v1.1 factory, a PASSKEY (P-256 / WebAuthn) payer, an
/// offline note verified through ERC-1271 (and ERC-6492 for an undeployed
/// payer), relayed by the payee in a userop sponsored by the v1.1 paymaster.
///
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org forge test --match-path test/Courier.fork.t.sol
contract CourierForkTest is Test {
    IEP6 constant EP = IEP6(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    ICbFactory constant FACTORY = ICbFactory(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    bytes4 constant EXECUTE = 0xb61d27f6;
    bytes32 constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;
    uint256 constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    struct WebAuthnAuth {
        bytes authenticatorData;
        string clientDataJSON;
        uint256 challengeIndex;
        uint256 typeIndex;
        uint256 r;
        uint256 s;
    }

    bool forked;
    DeployCourier dep;
    DeployV1.V1 v;
    DeployCourier.Courier c;
    MockUsdt usdt;
    address maintainer = makeAddr("maintainer");
    address sarraf = makeAddr("sarraf");
    uint256 tranche;

    uint256 constant PASSKEY = 0xC0FFEE_5EED_0001; // a P-256 scalar (test only)
    address payer; // passkey account
    bytes[] payerOwners;
    address payeeEoa;
    uint256 payeeEoaPk;
    address payee; // EOA-owned Coinbase account (the shop's phone)

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 b = vm.envOr("FORK_BLOCK", uint256(0));
        if (b == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, b);
        forked = true;

        usdt = new MockUsdt();
        dep = new DeployCourier();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        // One paymaster: DeployV1 wires its own relay into the v1 paymaster.
        (c.relay, c.paymaster) = (v.courier, v.paymaster);
        assertEq(address(c.paymaster.courier()), address(c.relay));
        assertEq(c.relay.accountFactory(), address(FACTORY));
        vm.deal(maintainer, 20 ether);
        vm.startPrank(maintainer);
        c.paymaster.deposit{value: 10 ether}();
        c.paymaster.addStake{value: 0.1 ether}(1 days);
        vm.stopPrank();
        // The sarraf's tank pays for its members' relays.
        vm.deal(address(this), 10 ether);
        c.paymaster.depositFor{value: 10 ether}(sarraf);

        // The fixture sarraf is a plain key, so it can never register recovery
        // words; stand that in for its deposit. Payer and payee stay real.
        vm.mockCall(
            address(v.recoveryModule),
            abi.encodeWithSelector(v.recoveryModule.hasRecoveryWords.selector, sarraf),
            abi.encode(true)
        );

        usdt.mint(sarraf, 100_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), 100_000e6);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        tranche = uint256(uint160(sarraf));

        // Payer: a passkey account exactly as the app creates it — owners
        // [passkey, RecoveryModule], nonce 0 — still COUNTERFACTUAL.
        (payer, payerOwners) = _passkeyAccount(PASSKEY);
        _member(payer);
        vm.prank(sarraf);
        v.pool.issue(payer, 500e6);

        (payeeEoa, payeeEoaPk) = makeAddrAndKey("shop-phone");
        bytes[] memory o = new bytes[](2);
        o[0] = abi.encode(payeeEoa);
        o[1] = abi.encode(address(v.recoveryModule));
        payee = FACTORY.createAccount(o, 0);
        _member(payee);
    }

    // ---------------------------------------------------------------- helpers

    function _member(address a) internal {
        vm.prank(sarraf);
        v.memberRegistry.addMember(a);
    }

    function _passkeyAccount(uint256 key) internal view returns (address acct, bytes[] memory owners) {
        (uint256 x, uint256 y) = vm.publicKeyP256(key);
        owners = new bytes[](2);
        owners[0] = abi.encode(x, y);
        owners[1] = abi.encode(address(v.recoveryModule));
        acct = FACTORY.getAddress(owners, 0);
    }

    function _b64url(bytes32 h) internal pure returns (string memory) {
        bytes memory s = bytes(vm.toBase64URL(abi.encodePacked(h)));
        uint256 n = s.length;
        while (n > 0 && s[n - 1] == "=") n--;
        bytes memory out = new bytes(n);
        for (uint256 i; i < n; ++i) out[i] = s[i];
        return string(out);
    }

    /// A WebAuthn assertion over `challenge`, as a passkey on the phone makes it.
    function _webauthn(uint256 key, bytes32 challenge, uint256 ownerIndex) internal pure returns (bytes memory) {
        bytes memory authData = abi.encodePacked(sha256("dovizir.com"), bytes1(0x05), bytes4(0));
        string memory cdj = string.concat(
            '{"type":"webauthn.get","challenge":"', _b64url(challenge), '","origin":"https://dovizir.com","crossOrigin":false}'
        );
        bytes32 h = sha256(abi.encodePacked(authData, sha256(bytes(cdj))));
        (bytes32 r, bytes32 s) = vm.signP256(key, h);
        uint256 su = uint256(s);
        if (su > P256_N / 2) su = P256_N - su; // the account rejects high-s
        return abi.encode(
            SignatureWrapper(ownerIndex, abi.encode(WebAuthnAuth(authData, cdj, 23, 1, uint256(r), su)))
        );
    }

    /// The Coinbase account's replay-safe wrapper, computed off-chain (the
    /// account may not exist yet) — what the SPA computes offline.
    function _replaySafe(address acct, bytes32 hash) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Coinbase Smart Wallet"),
                keccak256("1"),
                block.chainid,
                acct
            )
        );
        bytes32 structHash = keccak256(abi.encode(keccak256("CoinbaseSmartWalletMessage(bytes32 hash)"), hash));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _note(address from, uint256 amount, bytes32 nonce) internal view returns (CourierRelay.Authorization memory) {
        return CourierRelay.Authorization({
            from: from,
            to: payee,
            id: tranche,
            amount: amount,
            validAfter: block.timestamp - 60,
            validBefore: block.timestamp + 3 days,
            nonce: nonce
        });
    }

    /// The note as the app ships it: always 6492-wrapped with the account's
    /// creation call (harmless once deployed; lets the payee bind key→address offline).
    function _signNote(uint256 key, bytes[] memory owners, CourierRelay.Authorization memory a)
        internal
        view
        returns (bytes memory)
    {
        bytes memory inner = _webauthn(key, _replaySafe(a.from, c.relay.hashAuthorization(a)), 0);
        bytes memory create = abi.encodeCall(ICbFactory.createAccount, (owners, 0));
        return abi.encodePacked(abi.encode(address(FACTORY), create, inner), ERC6492_MAGIC);
    }

    function _fees(UserOperation memory op) internal view {
        uint256 fee = block.basefee * 2 + 1 gwei;
        if (fee > dep.maxFeePerGas()) fee = dep.maxFeePerGas();
        op.maxFeePerGas = fee;
        op.maxPriorityFeePerGas = 1 gwei < dep.maxPriorityFeePerGas() ? 1 gwei : dep.maxPriorityFeePerGas();
    }

    /// The relay op's callGasLimit; 0 = the paymaster's COURIER_CALL_GAS (tests override it to measure).
    uint256 cgl;

    function _payeeRelayOp(CourierRelay.Authorization memory a, bytes memory sig, uint256 nonce)
        internal
        view
        returns (UserOperation memory op)
    {
        op.sender = payee;
        op.nonce = nonce;
        op.callData = abi.encodeWithSelector(EXECUTE, address(c.relay), 0, abi.encodeCall(CourierRelay.relay, (a, sig)));
        op.callGasLimit = cgl == 0 ? c.paymaster.COURIER_CALL_GAS() : cgl;
        op.verificationGasLimit = 300_000;
        op.preVerificationGas = 100_000;
        _fees(op);
        op.paymasterAndData = abi.encodePacked(address(c.paymaster));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(payeeEoaPk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    function _handle(UserOperation memory op) internal {
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        vm.prank(payeeEoa, payeeEoa);
        EP.handleOps(ops, payable(makeAddr("bundler")));
    }

    /// Payer turns on offline payments: its FIRST op (deploys the passkey
    /// account) approves the relay, sponsored by the v1.1 paymaster.
    function _optInWithPasskey() internal {
        UserOperation memory op;
        op.sender = payer;
        op.initCode = abi.encodePacked(address(FACTORY), abi.encodeCall(ICbFactory.createAccount, (payerOwners, 0)));
        op.callData = abi.encodeWithSelector(
            EXECUTE, address(v.iou), 0, abi.encodeCall(IouToken.setApprovalForAll, (address(c.relay), true))
        );
        op.callGasLimit = 200_000;
        op.verificationGasLimit = 900_000; // the v1 Celo cap
        op.preVerificationGas = 100_000;
        _fees(op);
        op.paymasterAndData = abi.encodePacked(address(c.paymaster));
        op.signature = _webauthn(PASSKEY, EP.getUserOpHash(op), 0);
        _handle(op);
        assertGt(payer.code.length, 0, "deployed by its first op");
        assertTrue(v.iou.isApprovedForAll(payer, address(c.relay)), "opted in");
    }

    // ------------------------------------------------------------------- tests

    function test_fork_passkeyNote_relayedByPayee_sponsored() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _optInWithPasskey();
        // ...later, OFFLINE: the payer's phone signs a note with its passkey.
        CourierRelay.Authorization memory a = _note(payer, 120e6, keccak256("tea-and-bread"));
        bytes memory sig = _signNote(PASSKEY, payerOwners, a);
        // The bare 1271 form works too (the account answers itself).
        bytes32 rs = ICbAccount(payer).replaySafeHash(c.relay.hashAuthorization(a));
        assertEq(rs, _replaySafe(payer, c.relay.hashAuthorization(a)), "offline replay-safe hash matches the account");

        uint256 depositBefore = EP.balanceOf(address(c.paymaster));
        _handle(_payeeRelayOp(a, sig, 0));
        assertEq(v.iou.balanceOf(payee, tranche), 120e6, "payee paid");
        assertEq(v.iou.balanceOf(payer, tranche), 380e6);
        assertEq(uint8(c.relay.stateOf(payer, a.nonce)), uint8(CourierRelay.State.Relayed));
        assertLt(EP.balanceOf(address(c.paymaster)), depositBefore, "the maintainer paid the gas");
    }

    function test_fork_counterfactualPayer_6492_unsponsoredButValid() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        (address cf, bytes[] memory owners) = _passkeyAccount(PASSKEY + 1);
        _member(cf);
        vm.prank(sarraf);
        v.pool.issue(cf, 50e6);
        // Test-only shortcut: in production opting in deploys the account; here
        // the approval is forced so the ERC-6492 deploy path runs for real.
        vm.prank(cf);
        v.iou.setApprovalForAll(address(c.relay), true);
        vm.setNonceUnsafe(cf, 0);
        assertEq(cf.code.length, 0);

        CourierRelay.Authorization memory a = _note(cf, 20e6, keccak256("cf"));
        bytes memory sig = _signNote(PASSKEY + 1, owners, a);
        // Needs ~0.69M call gas: over COURIER_CALL_GAS, so the paymaster
        // refuses it in validation (never a sponsored revert)...
        cgl = 800_000;
        UserOperation memory op = _payeeRelayOp(a, sig, 0);
        cgl = 0;
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        vm.prank(payeeEoa, payeeEoa);
        vm.expectRevert();
        EP.handleOps(ops, payable(makeAddr("bundler")));
        // ...but the note itself is still good: anyone may relay it, paying gas.
        vm.prank(makeAddr("stranger"), makeAddr("stranger"));
        c.relay.relay(a, sig);
        assertGt(cf.code.length, 0, "relay deployed the payer through the real factory");
        assertEq(v.iou.balanceOf(payee, tranche), 20e6);
    }

    /// verify #87 V1: the loser is NOT refused in validation any more (that
    /// read third-party state: see DovizirPaymaster._checkCourier). It is
    /// sponsored, reverts inside the userop, moves nothing, and costs one op
    /// of the payee's quota. The app's preflight keeps honest clients from
    /// sending it at all.
    function test_fork_doubleSpend_loserRevertsInExecution_bounded() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _optInWithPasskey();
        CourierRelay.Authorization memory a1 = _note(payer, 300e6, keccak256("first"));
        CourierRelay.Authorization memory a2 = _note(payer, 300e6, keccak256("second"));
        bytes memory s1 = _signNote(PASSKEY, payerOwners, a1);
        bytes memory s2 = _signNote(PASSKEY, payerOwners, a2);
        _handle(_payeeRelayOp(a1, s1, 0));

        uint256 depositBefore = EP.balanceOf(address(c.paymaster));
        UserOperation memory op = _payeeRelayOp(a2, s2, 1);
        _handle(op);
        uint256 spent = depositBefore - EP.balanceOf(address(c.paymaster));
        assertLe(
            spent,
            (op.callGasLimit + 3 * op.verificationGasLimit + op.preVerificationGas) * op.maxFeePerGas,
            "bounded by the op's caps"
        );
        assertEq(v.iou.balanceOf(payee, tranche), 300e6, "the loser moved nothing");
        assertEq(uint8(c.relay.stateOf(payer, a2.nonce)), uint8(CourierRelay.State.Unused), "still a pending promise");
    }

    /// verify #87 V1, end to end: a stranger front-runs the payee's queued
    /// relay by relaying the same note directly. Before the fix the payee's op
    /// then failed validation ON-CHAIN (AA33) and the WHOLE handleOps reverted,
    /// taking an unrelated honest member's op down with it (and, off-chain,
    /// costing the paymaster its bundler reputation). Now the bundle lands.
    function test_fork_verify_thirdPartyFlip_doesNotRevertTheBundle() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _optInWithPasskey();
        CourierRelay.Authorization memory a = _note(payer, 50e6, keccak256("front-run"));
        bytes memory sig = _signNote(PASSKEY, payerOwners, a);
        UserOperation memory relayOp = _payeeRelayOp(a, sig, 0);

        // An unrelated honest member's op in the same bundle.
        (address byEoa, uint256 byPk) = makeAddrAndKey("bystander-phone");
        bytes[] memory o = new bytes[](2);
        o[0] = abi.encode(byEoa);
        o[1] = abi.encode(address(v.recoveryModule));
        address bystander = FACTORY.createAccount(o, 0);
        _member(bystander);
        UserOperation memory honest;
        honest.sender = bystander;
        honest.callData = abi.encodeWithSelector(
            EXECUTE, address(v.iou), 0, abi.encodeCall(IouToken.setApprovalForAll, (address(v.pool), true))
        );
        honest.callGasLimit = 150_000;
        honest.verificationGasLimit = 300_000;
        honest.preVerificationGas = 100_000;
        _fees(honest);
        honest.paymasterAndData = abi.encodePacked(address(c.paymaster));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(byPk, EP.getUserOpHash(honest));
        honest.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));

        // The stranger (no membership, no IOUs) lands first.
        vm.prank(makeAddr("stranger"), makeAddr("stranger"));
        c.relay.relay(a, sig);

        UserOperation[] memory ops = new UserOperation[](2);
        ops[0] = honest;
        ops[1] = relayOp;
        vm.prank(payeeEoa, payeeEoa);
        EP.handleOps(ops, payable(makeAddr("bundler"))); // reverted with FailedOp(1, "AA33 ...") before the fix
        assertTrue(v.iou.isApprovedForAll(bystander, address(v.pool)), "the honest op went through");
        assertEq(v.iou.balanceOf(payee, tranche), 50e6, "paid once (by the stranger's relay)");
    }

    /// A note produced by the SPA's own signer + codec (apps/spa/src/lib/courier,
    /// fixture from fork-fixture.test.ts) settles against the real Coinbase
    /// account: the TS replay-safe hash, WebAuthn wrapper, 6492 envelope and
    /// offline CREATE2 prediction all agree with the chain.
    function test_fork_spaMadeNote_settles() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        string memory f = vm.readFile("test/fixtures/courier-note.json");
        uint256 key = vm.parseJsonUint(f, ".p256TestKey");
        CourierRelay.Authorization memory a = CourierRelay.Authorization({
            from: vm.parseJsonAddress(f, ".from"),
            to: vm.parseJsonAddress(f, ".to"),
            id: vm.parseJsonUint(f, ".id"),
            amount: vm.parseJsonUint(f, ".amount"),
            validAfter: vm.parseJsonUint(f, ".validAfter"),
            validBefore: vm.parseJsonUint(f, ".validBefore"),
            nonce: vm.parseJsonBytes32(f, ".nonce")
        });
        assertEq(address(c.relay), 0x7870FC537d24D4b8ebb94088B96A71F8f50dA1a2, "fixture relay address drifted");
        assertEq(a.to, payee, "fixture payee drifted");
        assertEq(a.id, tranche, "fixture tranche drifted");
        bytes[] memory owners = new bytes[](2);
        owners[0] = vm.parseJsonBytes(f, ".owner0");
        owners[1] = abi.encode(address(v.recoveryModule));
        assertEq(FACTORY.getAddress(owners, 0), a.from, "TS CREATE2 prediction == factory");
        (uint256 x, uint256 y) = vm.publicKeyP256(key);
        assertEq(owners[0], abi.encode(x, y));

        _member(a.from);
        vm.prank(sarraf);
        v.pool.issue(a.from, 100e6);
        // Opt in exactly like the app: the passkey's first op deploys + approves.
        (payer, payerOwners) = (a.from, owners);
        UserOperation memory op;
        op.sender = payer;
        op.initCode = abi.encodePacked(address(FACTORY), abi.encodeCall(ICbFactory.createAccount, (owners, 0)));
        op.callData = abi.encodeWithSelector(
            EXECUTE, address(v.iou), 0, abi.encodeCall(IouToken.setApprovalForAll, (address(c.relay), true))
        );
        op.callGasLimit = 200_000;
        op.verificationGasLimit = 900_000; // the v1 Celo cap
        op.preVerificationGas = 100_000;
        _fees(op);
        op.paymasterAndData = abi.encodePacked(address(c.paymaster));
        op.signature = _webauthn(key, EP.getUserOpHash(op), 0);
        _handle(op);

        vm.warp(a.validAfter + 60);
        _handle(_payeeRelayOp(a, vm.parseJsonBytes(f, ".signature"), 0));
        assertEq(v.iou.balanceOf(payee, tranche), a.amount, "SPA-made note settled");
    }

    function test_fork_tamperedAmount_neverMovesFunds() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _optInWithPasskey();
        CourierRelay.Authorization memory a = _note(payer, 10e6, keccak256("small"));
        bytes memory sig = _signNote(PASSKEY, payerOwners, a);
        a.amount = 400e6; // the payee "edits" the note
        // Passes the (signature-free) validation, reverts in execution: the
        // residual cost a member can impose, bounded by its daily quota.
        _handle(_payeeRelayOp(a, sig, 0));
        assertEq(v.iou.balanceOf(payee, tranche), 0, "nothing moved");
        assertEq(v.iou.balanceOf(payer, tranche), 500e6);
    }

    // ------------------------------------------------------------ measurement

    /// Smallest callGasLimit with which the relay op still pays the payee: what
    /// a bundler's estimate converges to (Alto binary-searches the same way).
    function _minCgl(CourierRelay.Authorization memory a, bytes memory sig) internal returns (uint256 lo, uint256 used) {
        uint256 hi = 1_000_000;
        lo = 50_000;
        while (hi - lo > 1_000) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            cgl = mid;
            UserOperation memory op = _payeeRelayOp(a, sig, EP.getNonce(payee, 0));
            uint256 before = v.iou.balanceOf(payee, tranche);
            try this.handleExternal(op) {} catch {}
            bool ok = v.iou.balanceOf(payee, tranche) > before;
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
        lo = hi;
        cgl = lo;
        vm.recordLogs();
        _handle(_payeeRelayOp(a, sig, EP.getNonce(payee, 0)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 t0 = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != t0) continue;
            (,,, used) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256)); // actualGasUsed
        }
        cgl = 0;
    }

    /// Same search, but calling the payee account directly as the EntryPoint
    /// does with callGasLimit (no paymaster): for paths over the courier cap.
    function _minCallGas(CourierRelay.Authorization memory a, bytes memory sig) internal returns (uint256 lo) {
        bytes memory call = abi.encodeWithSelector(EXECUTE, address(c.relay), 0, abi.encodeCall(CourierRelay.relay, (a, sig)));
        uint256 hi = 1_500_000;
        lo = 50_000;
        while (hi - lo > 1_000) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(address(EP));
            (bool ok,) = payee.call{gas: mid}(call);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
        lo = hi;
    }

    function handleExternal(UserOperation memory op) external {
        _handle(op);
    }

    /// The numbers behind DovizirPaymaster.COURIER_CALL_GAS, on the real Celo
    /// EntryPoint, Coinbase factory and P-256 verifier at the forked block's
    /// real base fee. Run with -vv to see them.
    function test_fork_measure_relayCallGas() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _optInWithPasskey();
        // P-256 verification cost varies with the signature's scalars: take the
        // worst of several notes.
        (uint256 deployed, uint256 cost1) = (0, 0);
        for (uint256 i; i < 6; ++i) {
            CourierRelay.Authorization memory a = _note(payer, 10e6 + i, keccak256(abi.encode("measure", i)));
            (uint256 g, uint256 u) = _minCgl(a, _signNote(PASSKEY, payerOwners, a));
            emit log_named_uint("  sample min CGL", g);
            if (g > deployed) (deployed, cost1) = (g, u);
        }

        (address cf, bytes[] memory owners) = _passkeyAccount(PASSKEY + 7);
        _member(cf);
        vm.prank(sarraf);
        v.pool.issue(cf, 50e6);
        vm.prank(cf);
        v.iou.setApprovalForAll(address(c.relay), true);
        vm.setNonceUnsafe(cf, 0);
        CourierRelay.Authorization memory b = _note(cf, 10e6, keccak256("measure-6492"));
        uint256 cf6492 = _minCallGas(b, _signNote(PASSKEY + 7, owners, b));

        // The test EVM charges ops at ~1 gwei; price the measured gas at the
        // forked block's REAL base fee (+1 gwei priority) instead.
        uint256 price = block.basefee + 1 gwei;
        emit log_named_uint("base fee (gwei)", block.basefee / 1 gwei);
        emit log_named_uint("min CGL, deployed passkey payer", deployed);
        emit log_named_uint("  app sends (+15%)", deployed * 115 / 100);
        emit log_named_uint("  actualGasUsed (whole op)", cost1);
        emit log_named_uint("  cost at base fee (milli-CELO)", cost1 * price / 1e15);
        emit log_named_uint("min CGL, counterfactual payer (6492 deploy)", cf6492);
        emit log_named_uint("  app sends (+15%)", cf6492 * 115 / 100);
        assertGt(cf6492, c.paymaster.COURIER_CALL_GAS(), "6492 path does not fit (not sponsored)");
        // The production path (opt-in deploys the payer first) must fit the cap
        // with the app's 15% pad.
        assertLe(deployed * 115 / 100, c.paymaster.COURIER_CALL_GAS(), "padded relay fits COURIER_CALL_GAS");
    }
}
