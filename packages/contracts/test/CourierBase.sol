// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployCourier} from "../script/DeployCourier.s.sol";
import {DeployV1} from "../script/DeployV1.s.sol";
import {MockUsdt} from "../src/MockUsdt.sol";
import {CourierRelay, ICourierIou} from "../src/CourierRelay.sol";
import {DovizirPaymaster} from "../src/DovizirPaymaster.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {MockEntryPoint} from "./PaymasterBase.sol";

/// ERC-1271 smart account stand-in: one secp256k1 owner, accepts ERC-1155.
contract MockWallet {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        (bytes32 r, bytes32 s) = (bytes32(sig[0:32]), bytes32(sig[32:64]));
        return ecrecover(hash, uint8(sig[64]), r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function exec(address target, bytes calldata data) external {
        require(msg.sender == owner, "MockWallet: not owner");
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }
}

/// CREATE2 factory stand-in for ERC-6492 (counterfactual accounts).
contract MockFactory {
    function createAccount(address owner, bytes32 salt) external returns (address a) {
        a = getAddress(owner, salt);
        if (a.code.length == 0) a = address(new MockWallet{salt: salt}(owner));
    }

    function getAddress(address owner, bytes32 salt) public view returns (address) {
        bytes32 h = keccak256(
            abi.encodePacked(
                bytes1(0xff), address(this), salt, keccak256(abi.encodePacked(type(MockWallet).creationCode, abi.encode(owner)))
            )
        );
        return address(uint160(uint256(h)));
    }
}

/// Shared fixture: the real v1 stack from DeployV1 + a CourierRelay and a
/// v1.1 paymaster from DeployCourier, with a mock account factory.
abstract contract CourierBase is Test {
    bytes32 internal constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;
    uint256 internal constant T0 = 1_800_000_000;

    DeployCourier internal dep;
    DeployV1.V1 internal v;
    MockUsdt internal usdt;
    MockFactory internal factory;
    CourierRelay internal relay;
    DovizirPaymaster internal pm;

    address internal maintainer = makeAddr("maintainer");
    address internal sarraf = makeAddr("sarraf");
    address internal payer;
    uint256 internal payerPk;
    address internal payee;
    uint256 internal payeePk;
    address internal courierEoa = makeAddr("courier");
    uint256 internal tranche;

    function setUp() public virtual {
        vm.warp(T0);
        usdt = new MockUsdt();
        dep = new DeployCourier();
        v = dep.deploy(address(dep), maintainer, address(usdt));
        // The fixture's accounts are plain keys and mock wallets. The courier
        // tests run as if all had registered recovery words; the no-words
        // holding limit itself is in CourierHolding.t.sol and HoldingLimit.t.sol.
        vm.mockCall(
            address(v.recoveryModule),
            abi.encodeWithSelector(RecoveryModule.hasRecoveryWords.selector),
            abi.encode(true)
        );
        // v1 launches uncapped (DeployV1); the courier cap paths need the caps set.
        vm.startPrank(maintainer);
        v.guard.setDefaultWalletCap(2_000e6);
        v.guard.setDefaultSarrafCap(100_000e6);
        vm.stopPrank();
        factory = new MockFactory();
        // Relay pinned to the mock factory; paymaster with the exact v1 policy + courier.
        relay = new CourierRelay(ICourierIou(address(v.iou)), address(factory));
        pm = dep.paymasterFor(v, address(relay));

        usdt.mint(sarraf, 1_000_000e6);
        vm.startPrank(sarraf);
        usdt.approve(address(v.pool), type(uint256).max);
        v.pool.deposit(100_000e6);
        vm.stopPrank();
        vm.warp(T0 + 7 days);
        vm.prank(sarraf);
        v.sarrafRegistry.evaluate();
        require(v.sarrafRegistry.isCertified(sarraf), "fixture: certify");
        tranche = uint256(uint160(sarraf));

        (payer, payerPk) = makeAddrAndKey("payer");
        (payee, payeePk) = makeAddrAndKey("payee");
        _member(payer);
        _member(payee);
        _optIn(payer);
        _issue(payer, 1_000e6);
        // The EntryPoint's money side only (fork tests run the real one). The
        // sarraf's tank pays its members' gas, courier relays included.
        vm.etch(v.entryPoint, address(new MockEntryPoint()).code);
        vm.deal(address(this), 10 ether);
        pm.depositFor{value: 1 ether}(sarraf);
    }

    // ---------------------------------------------------------------- helpers

    function _member(address a) internal {
        vm.prank(sarraf);
        v.memberRegistry.addMember(a);
    }

    /// Out of the 100,000 the sarraf deposited in setUp (issue mints nothing).
    function _issue(address to, uint256 amount) internal {
        vm.prank(sarraf);
        v.pool.issue(to, amount);
    }

    function _optIn(address a) internal {
        vm.prank(a);
        v.iou.setApprovalForAll(address(relay), true);
    }

    function _auth(address from, address to, uint256 amount, bytes32 nonce)
        internal
        view
        returns (CourierRelay.Authorization memory a)
    {
        a = CourierRelay.Authorization({
            from: from,
            to: to,
            id: tranche,
            amount: amount,
            validAfter: block.timestamp - 60,
            validBefore: block.timestamp + 7 days,
            nonce: nonce
        });
    }

    function _sign(uint256 pk, CourierRelay.Authorization memory a) internal view returns (bytes memory) {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, relay.hashAuthorization(a));
        return abi.encodePacked(r, s, vv);
    }

    function _bal(address a) internal view returns (uint256) {
        return v.iou.balanceOf(a, tranche);
    }
}
