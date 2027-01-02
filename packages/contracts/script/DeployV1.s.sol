// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {MockUsdt} from "../src/MockUsdt.sol";
import {MockTankSwap} from "./mocks/MockTankSwap.sol";
import {
    DovizirTankSwap, IERC20Swap, ISwapRouter02, IUniswapV3PoolPrice, ITankDeposit
} from "../src/DovizirTankSwap.sol";
import {IouToken} from "../src/IouToken.sol";
import {SarrafRegistry} from "../src/SarrafRegistry.sol";
import {MemberRegistry} from "../src/MemberRegistry.sol";
import {ReservePool, IUsdt} from "../src/ReservePool.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {RecoveryModule} from "../src/RecoveryModule.sol";
import {CostTreasury, ITreasuryToken, IMemberCount, IGasTanks, IPriceRef, ISarrafBacking} from "../src/CostTreasury.sol";
import {TwapPriceRef, IPoolOracle} from "../src/TwapPriceRef.sol";
import {MockPriceRef} from "./mocks/MockPriceRef.sol";
import {ProtocolGuard} from "../src/ProtocolGuard.sol";
import {ShopEscrow, IShopIou, IShopMembers, IShopSarrafs} from "../src/ShopEscrow.sol";
import {TomanEscrow, ITomanIou, ITomanMembers, ITomanSarrafs} from "../src/TomanEscrow.sol";
import {StepRouter} from "../src/StepRouter.sol";
import {SealedPay, ISealedIou, ISealedMembers, ISealedSarrafs} from "../src/SealedPay.sol";
import {DovizirPaymaster, IEntryPointV06, IMembership, ICertification, IRecoveryRequests} from "../src/DovizirPaymaster.sol";
import {IIouToken} from "dovizir-acceptance/interfaces/IDovizir.sol";

/// @dev Handles are deliberately NOT on chain: a public handle → address registry
/// would expose every member's wallet, so the indexer holds them (directory.ts).
/// @title DeployV1 — the v1 guard-railed deploy (no NoteVault, Escrow, PurchaseInsurance or insurance fund)
/// @notice Deploys the v1 stack and wires it: the IOU token, the registries, the
/// cost treasury and reserve pool, the KYC / recovery modules, the
/// ProtocolGuard (caps + bounded pause) and the DovizirPaymaster (each sarraf
/// pays its members' gas, topped up with USDT). Every `noteVault` / `vault` slot that the v1 contracts
/// require is pointed at the burn address DEAD: v1 has no vault, so nothing can
/// ever be minted or claimed through it.
///
/// `deploy()` performs all `new` and init calls in ONE msg.sender context (the
/// contract running the script), without broadcasting, so a test can call it.
/// `run()` wraps it in a broadcast from PRIVATE_KEY and writes
/// deployments/<chainid>.json and deployments/<chainid>.env.
///
///   Local simulation (chain 31337, no broadcast):
///     PRIVATE_KEY=<key> forge script script/DeployV1.s.sol:DeployV1
///
///   Live broadcast (public chains require MAINTAINER and BUSINESS_APPROVER,
///   two wallets that are not the deployer's; production = Celo 42220):
///     PRIVATE_KEY=$PK MAINTAINER=$MAINT BUSINESS_APPROVER=$APPROVER \
///       forge script script/DeployV1.s.sol:DeployV1 --rpc-url $RPC --broadcast
contract DeployV1 is Script {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant TETHER_BASE = 0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2;
    /// Tether's own USDT on Celo (6 dp) — on the USDT0 Legacy Mesh with a direct Tron route.
    address internal constant TETHER_CELO = 0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e;
    uint256 internal constant CELO = 42220;
    uint256 internal constant CELO_SEPOLIA = 11142220;
    address internal constant ENTRYPOINT_DEFAULT = 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789;
    address internal constant CB_FACTORY_DEFAULT = 0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842;
    /// The paymaster's USDT top-up on Celo (verified on chain 2026-12-26): CELO's
    /// ERC-20 face, Uniswap v3 SwapRouter02 and the deep 0.01% CELO/USDT pool.
    address internal constant CELO_TOKEN = 0x471EcE3750Da237f93B8E339c536989b8978a438;
    address internal constant UNISWAP_ROUTER_CELO = 0x5615CDAb10dc425a742d643d949a7F474C01abc4;
    address internal constant UNISWAP_POOL_CELO = 0x6cde5f5a192fBf3fD84df983aa6DC30dbd9f8Fac;

    // Deploy parameters. Defaults match the spec; run() overrides them from env.
    // deploy() reads these, so a test gets the defaults without touching env.
    uint256 public twabWindow = 0; // 0 => production 7-day window
    address public entryPoint = ENTRYPOINT_DEFAULT;
    address public cbFactory = CB_FACTORY_DEFAULT;
    // No per-wallet and no per-sarraf limit at launch (maintainer decision). The
    // mechanism stays: the maintainer can set default or per-account caps later.
    uint256 public walletCap = type(uint256).max;
    uint256 public sarrafCap = type(uint256).max;
    // Dovizir recovery's dedicated signing key (RECOVERY_SIGNER). Zero = the
    // feature is off on chain until the maintainer sets one.
    address public recoverySigner;
    // The address that approves checked businesses (BUSINESS_APPROVER). Required
    // on a public chain: its first value is the deployer's to set, so it is set
    // here, in the deployment itself. Zero = nobody can be certified.
    address public businessApprover;
    // The server's smart account that opens sealed payments (SEAL_OPENER). Zero =
    // none until the maintainer sets one: then no seal is made or opened.
    address public sealOpener;
    // TOOLING ONLY, test chains (DEV_WORDS_EXEMPT): the qa sarraf is a plain
    // key with no smart account, so it can never register words.
    address[] internal devExempt;
    // Paymaster policy (review P1: gas caps bound what one op can extract;
    // quotas bound how many). These defaults fit a low-fee L2 (qa anvil, Base);
    // Celo (production) gets its own caps in the constructor below.
    uint256 public opsPerDay = 30; // per customer
    uint256 public sarrafOpsPerDay = 1_500; // per sarraf, its members + desk
    uint256 public maxCostPerOp = 0.002 ether;
    uint256 public maxPreVerificationGas = 400_000;
    uint256 public maxVerificationGasLimit = 1_500_000; // first op deploys the account
    uint256 public maxCallGasLimit = 1_000_000;
    uint256 public maxFeePerGas = 0.5 gwei;
    uint256 public maxPriorityFeePerGas = 0.01 gwei;

    /// The paymaster's caps are IMMUTABLE, so they must fit the target chain's
    /// fee market at deploy time. Celo prices gas in CELO with a 200 gwei base
    /// fee (flat in 2026-12) and ~0 priority: allow 5x headroom on the base fee
    /// (a governance raise must not brick sponsorship) and bound the prefund.
    /// Prefund (v0.6, with paymaster) = (call + 3*verification + PVG) * maxFee;
    /// a typical op at ~240 gwei is ~0.4 CELO, a first (deploying) op ~0.8 CELO.
    constructor() {
        if (block.chainid == CELO || block.chainid == CELO_SEPOLIA) {
            maxFeePerGas = 1_000 gwei;
            maxPriorityFeePerGas = 1 gwei;
            maxCostPerOp = 3 ether; // 3 CELO (~$0.13); the actual charge is gasUsed * price
            // MEASURED (decision 2026-12, ops/prod/measure-gas-fork.sh: Celo
            // fork, Alto 0.0.21, real EntryPoint + CB factory, passkey owner).
            // Largest op the app sends (sponsor.ts: Alto estimate +15%, VGL
            // +90k paymaster overhead): PVG 87k, VGL 690k (first op, deploys
            // the account), CGL 188k. Margins:
            //  - PVG is charged IN FULL whatever is used, so it is the cap a
            //    self-bundling sarraf profits from: tight, 1.37x (~2 KB more
            //    calldata than the largest batch measured);
            //  - VGL 1.3x the deploying first op (non-deploy ops send ~233k);
            //  - CGL for the desk's first deposit: ~300k of execution (fresh
            //    storage), and the app pads Alto's estimate 15% (a 400k cap
            //    refused it in the dress rehearsal). The sarraf pays its own
            //    ops from its tank; maintainer-paid ops have their own caps.
            maxPreVerificationGas = 120_000;
            maxVerificationGasLimit = 900_000;
            maxCallGasLimit = 800_000;
            // Launch quota: a wash op at the caps charges <= ~1.5M gas, a veto
            // ~1.25M; 300 ops + 60 vetoes is ~105 CELO/day per malicious sarraf
            // at 200 gwei (~26 at 50 gwei) against a 2,000 CELO deposit, vs
            // ~920/day with the old caps and 1,500 ops.
            sarrafOpsPerDay = 300;
        }
    }

    function _isPublic(uint256 id) internal pure returns (bool) {
        return id == CELO || id == CELO_SEPOLIA || id == 8453 || id == 84532 || id == 42161;
    }

    /// Audit A2: run() reads every parameter from the shell env, and the qa env
    /// (ops/qa/env.sh) exports a 15-minute TWAB_WINDOW. The window is
    /// IMMUTABLE, so on a mainnet it must be the 7-day default, and on Celo the
    /// backing token must be Tether's USDT.
    function _requireProductionParams(address usdt) internal view {
        if (block.chainid == CELO || block.chainid == 8453 || block.chainid == 42161) {
            require(
                twabWindow == 0 || twabWindow == 7 days,
                "DeployV1: TWAB_WINDOW must be the 7-day default on mainnet"
            );
        }
        if (block.chainid == CELO) {
            require(usdt == TETHER_CELO, "DeployV1: USDT must be Tether's USDT on Celo");
        }
    }

    struct V1 {
        address deployer;
        address maintainer;
        address usdt;
        address entryPoint;
        address cbFactory;
        IouToken iou;
        SarrafRegistry sarrafRegistry;
        MemberRegistry memberRegistry;
        ReservePool pool;
        KycRegistry kycRegistry;
        RecoveryModule recoveryModule;
        ProtocolGuard guard;
        DovizirPaymaster paymaster;
        address tankSwap; // zero: top-up with USDT is off
        CostTreasury costs; // deposit charges, redeem fees and donations
        ShopEscrow shopEscrow; // buyer protection for online shopping
        TomanEscrow tomanEscrow; // hawala held while toman is on its way
        StepRouter stepRouter; // the paymaster's one escrow slot, for the escrows and sealed payments
        SealedPay sealedPay; // payments to a handle, without its address
    }

    // ------------------------------------------------------------------ deploy

    /// @notice Steps 1–5 with no broadcast. Must be called from the same context
    /// for every `new` and init, since the one-time initializers check msg.sender.
    function deploy(address deployer, address maintainer, address usdt) public returns (V1 memory v) {
        v.deployer = deployer;
        v.maintainer = maintainer;
        v.usdt = usdt;
        v.entryPoint = entryPoint;
        v.cbFactory = cbFactory;

        // 1. Leaf contracts.
        v.iou = new IouToken();
        v.sarrafRegistry = new SarrafRegistry(twabWindow);
        v.memberRegistry = new MemberRegistry(v.sarrafRegistry);
        v.costs = new CostTreasury(
            ITreasuryToken(usdt),
            IMemberCount(address(v.memberRegistry)),
            ISarrafBacking(address(v.sarrafRegistry)),
            maintainer,
            _priceRef(usdt)
        );
        v.pool = new ReservePool(
            IUsdt(usdt), IIouToken(address(v.iou)), v.memberRegistry, v.sarrafRegistry, address(v.costs)
        );

        // 2. Modules that depend only on the registries.
        v.kycRegistry = new KycRegistry(v.memberRegistry, v.sarrafRegistry);
        v.recoveryModule = new RecoveryModule(v.memberRegistry, maintainer, recoverySigner);

        // 3. Guard rails.
        v.guard = new ProtocolGuard(maintainer, v.sarrafRegistry, walletCap, sarrafCap);

        v.shopEscrow = new ShopEscrow(
            IShopIou(address(v.iou)),
            IShopMembers(address(v.memberRegistry)),
            IShopSarrafs(address(v.sarrafRegistry)),
            maintainer
        );
        v.tomanEscrow = new TomanEscrow(
            ITomanIou(address(v.iou)),
            ITomanMembers(address(v.memberRegistry)),
            ITomanSarrafs(address(v.sarrafRegistry))
        );
        v.stepRouter = new StepRouter(address(v.shopEscrow), address(v.tomanEscrow));
        v.sealedPay = new SealedPay(
            ISealedIou(address(v.iou)),
            ISealedMembers(address(v.memberRegistry)),
            ISealedSarrafs(address(v.sarrafRegistry)),
            maintainer,
            sealOpener
        );

        // 4. Paymaster: the maintainer each sarraf pays its members' gas, for these targets only.
        address[] memory targets = new address[](10);
        targets[0] = address(v.iou);
        targets[1] = address(v.pool);
        targets[2] = address(v.memberRegistry);
        targets[3] = address(v.sarrafRegistry);
        targets[4] = address(v.kycRegistry);
        targets[5] = address(v.recoveryModule);
        targets[6] = address(v.costs);
        targets[7] = address(v.shopEscrow);
        targets[8] = address(v.tomanEscrow);
        targets[9] = address(v.sealedPay);
        v.paymaster = new DovizirPaymaster(
            DovizirPaymaster.Config({
                entryPoint: IEntryPointV06(entryPoint),
                owner: maintainer,
                accountFactory: cbFactory,
                members: IMembership(address(v.memberRegistry)),
                sarrafs: ICertification(address(v.sarrafRegistry)),
                recovery: IRecoveryRequests(address(v.recoveryModule)),
                usdt: usdt,
                opsPerDay: opsPerDay,
                sarrafOpsPerDay: sarrafOpsPerDay,
                maxCostPerOp: maxCostPerOp,
                maxPreVerificationGas: maxPreVerificationGas,
                maxVerificationGasLimit: maxVerificationGasLimit,
                maxCallGasLimit: maxCallGasLimit,
                maxFeePerGas: maxFeePerGas,
                maxPriorityFeePerGas: maxPriorityFeePerGas
            }),
            targets
        );
        v.tankSwap = _tankSwap(usdt, v.paymaster);
        if (v.tankSwap != address(0)) v.paymaster.initTopUpSwap(v.tankSwap);

        // 5. Wiring. v1 has no NoteVault: DEAD fills the IouToken vault slot.
        //    No insurance fund: the redeem fee goes to the CostTreasury.
        v.iou.init(address(v.pool), DEAD);
        v.sarrafRegistry.init(address(v.pool));
        if (businessApprover != address(0)) v.sarrafRegistry.initBusinessApprover(businessApprover);
        v.memberRegistry.init(address(v.pool));
        v.memberRegistry.initRecovery(address(v.recoveryModule));
        // A new sarraf adds members only with gas in its tank.
        v.memberRegistry.initPaymaster(address(v.paymaster));
        // No membership without a KYC level.
        v.memberRegistry.initKyc(address(v.kycRegistry));
        v.iou.initGuard(address(v.guard));
        // No recovery words, under 1,000 hawala. The pool and the DEAD vault
        // slot are exempt inside IouToken; the escrows and the sealed payments
        // hold others' money and must be listed here, once and for good.
        address[] memory exempt = new address[](devExempt.length + 3);
        for (uint256 i; i < devExempt.length; ++i) exempt[i] = devExempt[i];
        exempt[devExempt.length] = address(v.shopEscrow);
        exempt[devExempt.length + 1] = address(v.tomanEscrow);
        exempt[devExempt.length + 2] = address(v.sealedPay);
        v.iou.initHoldingGate(address(v.recoveryModule), exempt);
        // A buyer's report, dispute and appeal, and a toman party's due steps,
        // are sponsored whatever its sarraf does: the paymaster's one escrow
        // slot holds the router, which asks the escrow being called.
        v.paymaster.initShopEscrow(address(v.stepRouter));
        v.shopEscrow.initPaymaster(address(v.stepRouter));
        v.stepRouter.initPaymaster(address(v.paymaster));
        v.stepRouter.initSealedPay(address(v.sealedPay));
        // A sarraf may put its own hawala in the toman escrow (flows 2 and 4).
        v.pool.initHandOutEscrow(address(v.tomanEscrow));
        v.pool.initGuard(address(v.guard));
        v.pool.initFeeTreasury(address(v.costs));
        v.costs.init(address(v.pool), IGasTanks(address(v.paymaster)), v.tankSwap);
    }

    /// What the CostTreasury judges swaps against: the pool's 30-minute average
    /// on Celo, the mock's fixed rate on test chains, nothing elsewhere.
    function _priceRef(address usdt) internal returns (IPriceRef) {
        if (block.chainid == CELO && usdt == TETHER_CELO) {
            return IPriceRef(address(new TwapPriceRef(IPoolOracle(UNISWAP_POOL_CELO), usdt, CELO_TOKEN)));
        }
        if (block.chainid == 31337 || block.chainid == CELO_SEPOLIA) return IPriceRef(address(new MockPriceRef()));
        return IPriceRef(address(0));
    }

    /// Uniswap on Celo; a fixed-rate mock on the test chains (where USDT is the
    /// mock too); none elsewhere. The mock's constructor refuses mainnets.
    function _tankSwap(address usdt, DovizirPaymaster paymaster) internal returns (address) {
        if (block.chainid == CELO && usdt == TETHER_CELO) {
            return address(
                new DovizirTankSwap(
                    IERC20Swap(usdt),
                    IERC20Swap(CELO_TOKEN),
                    ISwapRouter02(UNISWAP_ROUTER_CELO),
                    IUniswapV3PoolPrice(UNISWAP_POOL_CELO),
                    ITankDeposit(address(paymaster))
                )
            );
        }
        if (block.chainid == 31337 || block.chainid == CELO_SEPOLIA) {
            return address(new MockTankSwap(MockUsdt(usdt), address(paymaster)));
        }
        return address(0);
    }

    // --------------------------------------------------------------------- run

    function run() external returns (V1 memory v) {
        // Dev/qa: PRIVATE_KEY. Public chains: a hardware wallet or keystore via
        // forge's --ledger / --account plus --sender (msg.sender here).
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        address deployer = pk != 0 ? vm.addr(pk) : msg.sender;

        twabWindow = vm.envOr("TWAB_WINDOW", twabWindow);
        entryPoint = vm.envOr("ENTRYPOINT", entryPoint);
        cbFactory = vm.envOr("CB_FACTORY", cbFactory);
        walletCap = vm.envOr("WALLET_CAP", walletCap);
        sarrafCap = vm.envOr("SARRAF_CAP", sarrafCap);
        opsPerDay = vm.envOr("OPS_PER_DAY", opsPerDay);
        maxCostPerOp = vm.envOr("MAX_COST_PER_OP", maxCostPerOp);
        sarrafOpsPerDay = vm.envOr("SARRAF_OPS_PER_DAY", sarrafOpsPerDay);
        maxFeePerGas = vm.envOr("MAX_FEE_PER_GAS", maxFeePerGas);
        maxPriorityFeePerGas = vm.envOr("MAX_PRIORITY_FEE_PER_GAS", maxPriorityFeePerGas);

        address maintainer = vm.envOr("MAINTAINER", address(0));
        if (_isPublic(block.chainid)) {
            require(
                maintainer != address(0) && maintainer != deployer,
                "DeployV1: MAINTAINER must be set and differ from deployer"
            );
        } else if (maintainer == address(0)) {
            maintainer = deployer;
        }

        recoverySigner = vm.envOr("RECOVERY_SIGNER", recoverySigner);
        businessApprover = vm.envOr("BUSINESS_APPROVER", businessApprover);
        if (_isPublic(block.chainid)) {
            require(
                businessApprover != address(0) && businessApprover != maintainer && businessApprover != deployer
                    && businessApprover != recoverySigner,
                "DeployV1: BUSINESS_APPROVER must be set and be its own wallet"
            );
        } else if (businessApprover == address(0)) {
            businessApprover = maintainer; // dev chain only
        }
        sealOpener = vm.envOr("SEAL_OPENER", sealOpener);
        devExempt = vm.envOr("DEV_WORDS_EXEMPT", ",", devExempt);
        require(
            devExempt.length == 0 || block.chainid == 31337 || block.chainid == CELO_SEPOLIA,
            "DeployV1: DEV_WORDS_EXEMPT is for test chains only"
        );
        if (_isPublic(block.chainid) && recoverySigner != address(0)) {
            require(
                recoverySigner != maintainer && recoverySigner != deployer,
                "DeployV1: RECOVERY_SIGNER must be its own wallet"
            );
        }

        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();

        address usdt = vm.envOr("USDT", address(0));
        if (usdt == address(0)) {
            if (block.chainid == CELO) usdt = TETHER_CELO;
            else if (block.chainid == 8453) usdt = TETHER_BASE;
            // Dev chain and Celo Sepolia (the public qa testnet): an open-mint
            // 6-dp test token — Tether has no USDT on Celo's testnet.
            else if (block.chainid == 31337 || block.chainid == CELO_SEPOLIA) usdt = address(new MockUsdt());
            else revert("DeployV1: set USDT for this chain (testnets: a 6-dp test token)");
        }

        _requireProductionParams(usdt);
        v = deploy(deployer, maintainer, usdt);

        vm.stopBroadcast();

        _report(v);
        // Only a real broadcast writes deployments/<chainid>.*: a dry run (or a
        // --fork-url simulation against mainnet) must never leave a file of
        // addresses that do not exist on that chain — the trap that left the
        // committed 84532 file holding anvil addresses. 31337 (local dev) always writes.
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || block.chainid == 31337) {
            _write(v);
        } else {
            console2.log("(dry run: deployments/ not written; add --broadcast to deploy)");
        }
    }

    // ------------------------------------------------------------ report/write

    function _report(V1 memory v) internal view {
        console2.log("== Dovizir v1 deployed ==");
        console2.log("usdt           ", v.usdt);
        console2.log("iouToken       ", address(v.iou));
        console2.log("sarrafRegistry ", address(v.sarrafRegistry));
        console2.log("memberRegistry ", address(v.memberRegistry));
        console2.log("reservePool    ", address(v.pool));
        console2.log("kycRegistry    ", address(v.kycRegistry));
        console2.log("recoveryModule ", address(v.recoveryModule));
        console2.log("protocolGuard  ", address(v.guard));
        console2.log("paymaster      ", address(v.paymaster));
        console2.log("tankSwap       ", v.tankSwap);
        console2.log("costTreasury   ", address(v.costs));
        console2.log("shopEscrow     ", address(v.shopEscrow));
        console2.log("tomanEscrow    ", address(v.tomanEscrow));
        console2.log("stepRouter     ", address(v.stepRouter));
        console2.log("sealedPay      ", address(v.sealedPay));
        console2.log("sealOpener     ", sealOpener);
        console2.log("entryPoint     ", v.entryPoint);
        console2.log("cbFactory      ", v.cbFactory);
        console2.log("maintainer     ", v.maintainer);
        console2.log("recoverySigner ", recoverySigner);
        console2.log("businessApprover", businessApprover);
    }

    function _write(V1 memory v) internal {
        vm.createDir("deployments", true);
        string memory chainId = vm.toString(block.chainid);

        // ---- deployments/<chainid>.json (machine-readable) ----
        string memory obj = "deployment";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "usdt", v.usdt);
        vm.serializeAddress(obj, "iouToken", address(v.iou));
        vm.serializeAddress(obj, "sarrafRegistry", address(v.sarrafRegistry));
        vm.serializeAddress(obj, "memberRegistry", address(v.memberRegistry));
        vm.serializeAddress(obj, "reservePool", address(v.pool));
        vm.serializeAddress(obj, "kycRegistry", address(v.kycRegistry));
        vm.serializeAddress(obj, "recoveryModule", address(v.recoveryModule));
        vm.serializeAddress(obj, "protocolGuard", address(v.guard));
        vm.serializeAddress(obj, "paymaster", address(v.paymaster));
        vm.serializeAddress(obj, "tankSwap", v.tankSwap);
        vm.serializeAddress(obj, "costTreasury", address(v.costs));
        vm.serializeAddress(obj, "shopEscrow", address(v.shopEscrow));
        vm.serializeAddress(obj, "tomanEscrow", address(v.tomanEscrow));
        vm.serializeAddress(obj, "stepRouter", address(v.stepRouter));
        vm.serializeAddress(obj, "sealedPay", address(v.sealedPay));
        vm.serializeAddress(obj, "entryPoint", v.entryPoint);
        vm.serializeAddress(obj, "cbFactory", v.cbFactory);
        string memory json = vm.serializeAddress(obj, "maintainer", v.maintainer);
        string memory jsonPath = string.concat("deployments/", chainId, ".json");
        vm.writeJson(json, jsonPath);
        console2.log("wrote", jsonPath);

        // ---- deployments/<chainid>.env (NEXT_PUBLIC_* block for the web app) ----
        string memory env = string.concat("# Generated by script/DeployV1.s.sol for chainId ", chainId, "\n");
        env = string.concat(env, _line("USDT", v.usdt));
        env = string.concat(env, _line("IOU_TOKEN", address(v.iou)));
        env = string.concat(env, _line("SARRAF_REGISTRY", address(v.sarrafRegistry)));
        env = string.concat(env, _line("MEMBER_REGISTRY", address(v.memberRegistry)));
        env = string.concat(env, _line("RESERVE_POOL", address(v.pool)));
        env = string.concat(env, _line("KYC_REGISTRY", address(v.kycRegistry)));
        env = string.concat(env, _line("RECOVERY_MODULE", address(v.recoveryModule)));
        env = string.concat(env, _line("PROTOCOL_GUARD", address(v.guard)));
        env = string.concat(env, _line("PAYMASTER", address(v.paymaster)));
        env = string.concat(env, _line("TANK_SWAP", v.tankSwap));
        env = string.concat(env, _line("COST_TREASURY", address(v.costs)));
        env = string.concat(env, _line("SHOP_ESCROW", address(v.shopEscrow)));
        env = string.concat(env, _line("TOMAN_ESCROW", address(v.tomanEscrow)));
        env = string.concat(env, _line("STEP_ROUTER", address(v.stepRouter)));
        env = string.concat(env, _line("SEALED_PAY", address(v.sealedPay)));
        env = string.concat(env, _line("ENTRYPOINT", v.entryPoint));
        env = string.concat(env, _line("CB_FACTORY", v.cbFactory));
        env = string.concat(env, _line("MAINTAINER", v.maintainer));
        string memory envPath = string.concat("deployments/", chainId, ".env");
        vm.writeFile(envPath, env);
        console2.log("wrote", envPath);
    }

    function _line(string memory name, address addr) internal pure returns (string memory) {
        return string.concat("NEXT_PUBLIC_", name, "_ADDRESS=", vm.toString(addr), "\n");
    }
}
