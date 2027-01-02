// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Business} from "./Business.sol";
import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {DovizirPaymaster, UserOperation} from "../src/DovizirPaymaster.sol";
import {DovizirTankSwap} from "../src/DovizirTankSwap.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";

interface IEP {
    function handleOps(UserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(UserOperation calldata op) external view returns (bytes32);
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
}

interface ICbf {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
    function getAddress(bytes[] calldata owners, uint256 nonce) external view returns (address);
}

interface IUsdtF {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// The sarraf tanks on a fork of Celo mainnet, with the REAL EntryPoint v0.6,
/// Coinbase Smart Wallet, Tether USDT and Uniswap v3 pool, deployed by DeployV1
/// with production parameters:
///   FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org \
///     forge test --celo --match-path test/PaymasterTank.fork.t.sol -vv
contract PaymasterTankForkTest is Test {
    IEP constant EP = IEP(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);
    ICbf constant FACTORY = ICbf(0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842);
    IUsdtF constant USDT = IUsdtF(0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e);
    /// The Legacy Mesh pool: holds real Celo USDT.
    address constant MESH = 0xf10E161027410128E63E75D0200Fb6d34b2db243;

    bool internal forked;
    DeployV1.V1 internal v;
    DovizirPaymaster internal pm;
    DovizirTankSwap internal swapper;
    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf-desk");

    address internal desk; // a brand-new desk: passkey account, no code, no CELO
    address internal deskOwner;
    uint256 internal deskPk;
    bytes[] internal deskOwners;

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forked = true;

        DeployV1 dep = new DeployV1();
        v = dep.deploy(address(dep), maintainer, address(USDT));
        vm.prank(maintainer);
        v.guard.lowerIssuanceFee(0); // amounts here are exact (CostTreasury.fork.t.sol tests the charge)
        pm = v.paymaster;
        swapper = DovizirTankSwap(payable(v.tankSwap));
        vm.mockCall(address(v.recoveryModule), abi.encodeWithSignature("hasRecoveryWords(address)"), abi.encode(true));

        vm.deal(maintainer, 100 ether);
        vm.startPrank(maintainer);
        pm.deposit{value: 20 ether}();
        pm.addStake{value: 1 ether}(1 days);
        vm.stopPrank();

        _usdt(sarraf, 6_000e6);
        vm.startPrank(sarraf);
        USDT.approve(address(v.pool), 6_000e6);
        v.pool.deposit(6_000e6);
        vm.warp(block.timestamp + 7 days);
        Business.evaluate(v.sarrafRegistry);
        vm.stopPrank();
        assertTrue(v.sarrafRegistry.isCertified(sarraf), "certified");

        (deskOwner, deskPk) = makeAddrAndKey("desk-device");
        deskOwners.push(abi.encode(deskOwner));
        desk = FACTORY.getAddress(deskOwners, 0);
        _usdt(desk, 1_100e6);
    }

    function _usdt(address to, uint256 amount) internal {
        vm.prank(MESH);
        USDT.transfer(to, amount);
    }

    // ------------------------------------------------------------- op helpers

    function _op(address sender, bytes memory callData) internal view returns (UserOperation memory op) {
        op.sender = sender;
        op.nonce = EP.getNonce(sender, 0);
        op.callData = callData;
        op.callGasLimit = 350_000;
        op.verificationGasLimit = 600_000;
        op.preVerificationGas = 60_000;
        op.maxPriorityFeePerGas = 0.001 gwei;
        op.maxFeePerGas = block.basefee * 2 + 0.001 gwei;
        op.paymasterAndData = abi.encodePacked(address(pm), uint48(block.timestamp + 10 minutes));
        if (sender == desk && sender.code.length == 0) {
            op.initCode = abi.encodePacked(address(FACTORY), abi.encodeCall(ICbf.createAccount, (deskOwners, 0)));
            op.verificationGasLimit = 850_000;
        }
    }

    function _sign(UserOperation memory op, uint256 pk) internal view {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, EP.getUserOpHash(op));
        op.signature = abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    /// The desk account's ERC-1271 signature over `hash` (Coinbase Smart
    /// Wallet's replay-safe wrapping), valid before the account exists.
    function _deskSignature(bytes32 hash) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Coinbase Smart Wallet"),
                keccak256("1"),
                block.chainid,
                desk
            )
        );
        bytes32 safe = keccak256(
            abi.encodePacked(
                "\x19\x01", domain, keccak256(abi.encode(keccak256("CoinbaseSmartWalletMessage(bytes32 hash)"), hash))
            )
        );
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(deskPk, safe);
        return abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, vv)));
    }

    function _fuelOp(uint256 amount, uint256 minCelo, bytes32 nonce) internal view returns (UserOperation memory op) {
        op = _op(desk, abi.encodeWithSelector(bytes4(0x34fcd5be), new Call[](0)));
        op.verificationGasLimit = 850_000;
        op.callGasLimit = 60_000;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                USDT.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        keccak256(
                            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                        ),
                        desk,
                        address(pm),
                        amount,
                        uint256(0),
                        validBefore,
                        nonce
                    )
                )
            )
        );
        op.paymasterAndData = abi.encodePacked(
            address(pm),
            abi.encode(DovizirPaymaster.Fuel(amount, minCelo, validBefore, nonce, _deskSignature(digest)))
        );
        _sign(op, deskPk);
    }

    /// What the paymaster owes its users and the maintainer.
    function _accounted() internal view returns (uint256) {
        return pm.maintainerFund() + pm.tankOf(sarraf) + pm.tankOf(desk);
    }

    /// Run one op; the books must give up at least what the EntryPoint took.
    function _handle(UserOperation memory op) internal returns (uint256 taken, uint256 booked) {
        uint256 dep = EP.balanceOf(address(pm));
        uint256 books = _accounted();
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        EP.handleOps(ops, payable(makeAddr("bundler")));
        taken = dep - EP.balanceOf(address(pm));
        booked = books - _accounted();
        assertGe(booked, taken, "the paymaster never loses");
        emit log_named_uint("  taken from the deposit (wei)", taken);
        emit log_named_uint("  charged on the books (wei)", booked);
        emit log_named_uint("  margin in gas", (booked - taken) / (block.basefee + 0.001 gwei));
    }

    // ------------------------------------------------------------------ tests

    /// A brand-new, uncertified desk with no CELO at all: one op deploys its
    /// account and fills its tank from USDT; its first deposit then runs on
    /// that tank; it sells the rest back to USDT.
    function test_fork_newDesk_topUp_firstDeposit_withdraw() public {
        if (!forked) return vm.skip(true);
        uint256 quote = swapper.quoteUsdtToCelo(5e6);
        emit log_named_uint("5 USDT buys CELO (wei)", quote);

        UserOperation memory op = _fuelOp(5e6, (quote * 98) / 100, "n1");
        uint256 dep = EP.balanceOf(address(pm));
        uint256 fund = pm.maintainerFund();
        uint256 g = gasleft();
        UserOperation[] memory ops = new UserOperation[](1);
        ops[0] = op;
        EP.handleOps(ops, payable(makeAddr("bundler")));
        emit log_named_uint("top-up handleOps gas", g - gasleft());

        uint256 tank = pm.tankOf(desk);
        assertGt(tank, (quote * 97) / 100);
        assertEq(desk.balance, 0, "never held CELO");
        assertEq(USDT.balanceOf(desk), 1_095e6);
        assertEq(pm.maintainerFund(), fund, "the maintainer only floated the gas");
        // deposit grew by the CELO bought minus the gas taken: the books match
        assertGe(EP.balanceOf(address(pm)) - dep, tank, "tank is backed");

        Call[] memory calls = new Call[](2);
        calls[0] = Call(address(USDT), 0, abi.encodeCall(IUsdtF.approve, (address(v.pool), 1_000e6)));
        calls[1] = Call(address(v.pool), 0, abi.encodeWithSignature("deposit(uint256)", 1_000e6));
        op = _op(desk, abi.encodeWithSelector(bytes4(0x34fcd5be), calls));
        _sign(op, deskPk);
        _handle(op);
        assertEq(v.pool.backingOf(desk), 1_000e6, "first deposit, paid from its own tank");

        calls[0] = Call(
            address(pm), 0, abi.encodeCall(DovizirPaymaster.withdraw, (payable(address(swapper)), type(uint256).max))
        );
        calls[1] = Call(address(swapper), 0, abi.encodeCall(DovizirTankSwap.sellCelo, (0, desk)));
        op = _op(desk, abi.encodeWithSelector(bytes4(0x34fcd5be), calls));
        _sign(op, deskPk);
        uint256 usdtBefore = USDT.balanceOf(desk);
        uint256 free = pm.tankOf(desk);
        EP.handleOps(_one(op), payable(makeAddr("bundler")));
        emit log_named_uint("tank before withdraw (wei)", free);
        emit log_named_uint("USDT back", USDT.balanceOf(desk) - usdtBefore);
        assertGt(USDT.balanceOf(desk), usdtBefore, "came back as USDT");
        assertEq(address(swapper).balance, 0, "the swap keeps nothing");
        assertLt(pm.tankOf(desk), free / 10, "only the unused reservation stays");
    }

    function _one(UserOperation memory op) internal pure returns (UserOperation[] memory ops) {
        ops = new UserOperation[](1);
        ops[0] = op;
    }

    /// postOp's allowance on the real EntryPoint, per path.
    function test_fork_charges_coverTheEntryPoint_onEveryPath() public {
        if (!forked) return vm.skip(true);
        (address memberOwner, uint256 memberPk) = makeAddrAndKey("member-device");
        bytes[] memory owners = new bytes[](2);
        owners[0] = abi.encode(memberOwner);
        owners[1] = abi.encode(address(v.recoveryModule));
        address member = FACTORY.getAddress(owners, 0);
        FACTORY.createAccount(owners, 0);
        address member2 = FACTORY.getAddress(owners, 1);
        FACTORY.createAccount(owners, 1);
        vm.prank(sarraf);
        v.memberRegistry.addMember(member);
        pm.depositFor{value: 5 ether}(sarraf);

        emit log("member op, sarraf's tank");
        UserOperation memory op = _op(member, _exec(address(v.recoveryModule), abi.encodeCall(RecoveryModule.setRecoverer, (sarraf))));
        _sign(op, memberPk);
        (, uint256 booked) = _handle(op);
        assertEq(5 ether - pm.tankOf(sarraf), booked);

        emit log("recovery veto, maintainer");
        vm.prank(sarraf);
        v.recoveryModule.initiate(member, bytes32(uint256(1)), bytes32(uint256(2)));
        op = _op(member, _exec(address(v.recoveryModule), abi.encodeCall(RecoveryModule.cancel, (member))));
        op.callGasLimit = 120_000;
        _sign(op, memberPk);
        _handle(op);

        emit log("leave with an empty tank, maintainer");
        vm.prank(sarraf);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
        op = _op(member, _exec(address(v.memberRegistry), abi.encodeCall(MemberRegistry.leave, (address(0)))));
        op.callGasLimit = 250_000;
        _sign(op, memberPk);
        _handle(op);
        assertFalse(v.memberRegistry.isMember(member), "left despite the empty tank");

        emit log("member op, from locked gas");
        vm.prank(sarraf);
        v.memberRegistry.addMember(member2);
        vm.prank(sarraf);
        pm.withdraw(payable(makeAddr("out")), type(uint256).max);
        pm.depositLocked{value: 5 ether}(sarraf);
        op = _op(member2, _exec(address(v.recoveryModule), abi.encodeCall(RecoveryModule.setRecoverer, (sarraf))));
        _sign(op, memberPk);
        _handle(op);
        assertLt(pm.lockedOf(sarraf), 5 ether);
        assertEq(pm.lockedOf(sarraf), pm.tankOf(sarraf), "all of it came out of the locked part");

        emit log("leave, from the reserve");
        // Two more members: the whole locked part is now reserve.
        vm.startPrank(sarraf);
        v.memberRegistry.addMember(makeAddr("m3"));
        v.memberRegistry.addMember(makeAddr("m4"));
        vm.stopPrank();
        assertEq(pm.spendable(sarraf), 0);
        uint256 lockedBefore = pm.lockedOf(sarraf);
        uint256 fundBefore = pm.maintainerFund();
        op = _op(member2, _exec(address(v.memberRegistry), abi.encodeCall(MemberRegistry.leave, (address(0)))));
        op.callGasLimit = 250_000;
        _sign(op, memberPk);
        _handle(op);
        assertFalse(v.memberRegistry.isMember(member2));
        emit log_named_uint("reserve used (wei)", lockedBefore - pm.lockedOf(sarraf));
        assertEq(pm.maintainerFund(), fundBefore, "the reserve paid, not the maintainer");

        emit log("top-up whose swap fails");
        uint256 usdt = USDT.balanceOf(desk);
        op = _fuelOp(5e6, swapper.quoteUsdtToCelo(10e6), "n2");
        _handle(op);
        assertEq(USDT.balanceOf(desk), usdt - pm.FUEL_FAIL_FEE());
        assertEq(pm.tankOf(desk), 0);
    }

    function _exec(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(bytes4(0xb61d27f6), target, uint256(0), data);
    }
}
