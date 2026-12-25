// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {DeployV1} from "../../script/DeployV1.s.sol";
import {AuthLib} from "dovizir-acceptance/AuthLib.sol";
import {RedTeamBase, IUsdtT} from "./RedTeamBase.sol";

/// A holder / sarraf that re-enters the protocol from its ERC-1155 receive hook.
contract Reenterer {
    DeployV1.V1 internal v;
    address[] internal sarrafs;
    uint256 public mode;
    uint256 public reentries;

    constructor(DeployV1.V1 memory v_) {
        v = v_;
    }

    function arm(uint256 mode_, address[] calldata sarrafs_) external {
        mode = mode_;
        sarrafs = sarrafs_;
    }

    function exec(address target, bytes calldata data) external returns (bool ok) {
        (ok,) = target.call(data);
    }

    function onERC1155Received(address, address, uint256 id, uint256 value, bytes calldata) external returns (bytes4) {
        uint256 m = mode;
        mode = 0; // one level deep
        if (m != 0 && msg.sender == address(v.iou)) {
            address s = address(uint160(id));
            address o = sarrafs[m % sarrafs.length];
            bool ok;
            if (m % 4 == 0) {
                (ok,) = address(v.pool).call(abi.encodeCall(v.pool.redeem, (s, value)));
            } else if (m % 4 == 1) {
                (ok,) = address(v.pool).call(abi.encodeCall(v.pool.migrate, (s, o, value)));
            } else if (m % 4 == 2) {
                (ok,) = address(v.memberRegistry).call(abi.encodeCall(v.memberRegistry.leave, (o)));
            } else {
                (ok,) = address(v.iou).call(abi.encodeCall(v.iou.safeTransferFrom, (address(this), o, id, value, "")));
            }
            if (ok) ++reentries;
        }
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }
}

contract ReserveHandler is Test {
    DeployV1.V1 internal v;
    IUsdtT internal usdt;
    bool internal forked;
    address internal maintainer;

    /// 0..4 are sarraf candidates, the rest plain holders; the last is a contract.
    address[] public actors;
    mapping(address => uint256) internal pk;
    Reenterer public re;
    uint256 internal constant SARRAFS = 5;

    // ghosts
    uint256 public gIn;
    uint256 public gRedeemed;
    uint256 public gWithdrawn;
    uint256 public gFees;
    uint256 public gTreasuryPaid;
    mapping(bytes32 => uint256) public calls;

    constructor(DeployV1.V1 memory v_, IUsdtT usdt_, bool forked_, address maintainer_) {
        v = v_;
        usdt = usdt_;
        forked = forked_;
        maintainer = maintainer_;
        for (uint256 i; i < 10; ++i) {
            (address a, uint256 k) = makeAddrAndKey(string.concat("rt.actor", vm.toString(i)));
            actors.push(a);
            pk[a] = k;
        }
        re = new Reenterer(v_);
        actors.push(address(re));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function _a(uint256 s) internal view returns (address) {
        return actors[s % actors.length];
    }

    /// Sarraf candidates: actors 0..4 plus the reentrant contract.
    function _s(uint256 s) internal view returns (address) {
        uint256 i = s % (SARRAFS + 1);
        return i == SARRAFS ? address(re) : actors[i];
    }

    function _as(address who, address target, bytes memory data) internal returns (bool ok) {
        if (who == address(re)) return re.exec(target, data);
        vm.prank(who);
        (ok,) = target.call(data);
    }

    function _count(bytes32 op, bool ok) internal {
        if (ok) ++calls[op];
    }

    /// Re-read balances around every call that can move pool USDT, so nested
    /// (reentrant) redemptions are accounted too.
    modifier tracked() {
        uint256 p = usdt.balanceOf(address(v.pool));
        uint256 f = usdt.balanceOf(address(v.fund));
        _;
        uint256 p2 = usdt.balanceOf(address(v.pool));
        uint256 f2 = usdt.balanceOf(address(v.fund));
        if (p2 < p) gRedeemed += p - p2;
        if (f2 > f) gFees += f2 - f;
    }

    // ------------------------------------------------------------- reserve ops

    function deposit(uint256 s, uint256 amt) external {
        address a = s % 3 == 0 ? _a(s >> 8) : _s(s >> 8);
        amt = _bound(amt, 1, 500_000e6);
        if (forked) {
            deal(address(usdt), a, usdt.balanceOf(a) + amt);
        } else {
            (bool m,) = address(usdt).call(abi.encodeWithSignature("mint(address,uint256)", a, amt));
            require(m);
        }
        _as(a, address(usdt), abi.encodeCall(usdt.approve, (address(v.pool), amt)));
        bool ok = _as(a, address(v.pool), abi.encodeCall(v.pool.deposit, (amt)));
        if (ok) gIn += amt;
        _count("deposit", ok);
    }

    function withdrawExcess(uint256 s, uint256 amt, bool raw) external tracked {
        address a = _s(s);
        uint256 max = v.pool.withdrawableExcessOf(a);
        if (!raw && max == 0) return;
        amt = raw ? _bound(amt, 1, 600_000e6) : _bound(amt, 1, max);
        uint256 before = v.pool.backingOf(a);
        bool ok = _as(a, address(v.pool), abi.encodeCall(v.pool.withdrawExcess, (amt)));
        // The view must never promise more than the call accepts (unless paused).
        if (!raw && !v.guard.paused()) assertTrue(ok, "withdrawableExcessOf over-promises");
        if (ok) {
            assertGe(before - amt, v.pool.outstandingOf(a), "withdrew backing under IOUs");
            ++calls["withdraw"];
        }
    }

    function issue(uint256 s, uint256 h, uint256 amt) external tracked {
        address sa = _s(s);
        // Prefer a certified sarraf with headroom, so the campaign issues often.
        for (uint256 i; i <= SARRAFS; ++i) {
            sa = _s(s % 1000 + i);
            if (v.sarrafRegistry.isCertified(sa) && v.pool.backingOf(sa) > v.pool.outstandingOf(sa)) break;
        }
        address to = _a(h);
        address cur = v.memberRegistry.sarrafOf(to);
        if (cur != address(0)) sa = cur;
        uint256 room = v.pool.backingOf(sa) - v.pool.outstandingOf(sa);
        if (!v.sarrafRegistry.isCertified(sa) || room == 0) return;
        if (v.memberRegistry.sarrafOf(to) == address(0)) {
            _as(sa, address(v.memberRegistry), abi.encodeCall(v.memberRegistry.addMember, (to)));
        }
        amt = _bound(amt, 1, room < 2_000e6 || h % 4 == 0 ? room : 2_000e6);
        _count("issue", _as(sa, address(v.pool), abi.encodeCall(v.pool.issue, (to, amt))));
    }

    function redeem(uint256 h, uint256 s, uint256 amt) external tracked {
        (address who, address sa, uint256 bal) = _holding(h, s);
        if (bal == 0) return;
        amt = _bound(amt, 1, bal);
        _count("redeem", _as(who, address(v.pool), abi.encodeCall(v.pool.redeem, (sa, amt))));
    }

    function migrate(uint256 h, uint256 s, uint256 t, uint256 amt) external tracked {
        // Look for a holder of a DE-certified tranche; fall back to any holding.
        (address who, address from, uint256 bal) = _holding(h, s);
        for (uint256 i; i <= SARRAFS && v.sarrafRegistry.isCertified(from); ++i) {
            (address w, address f, uint256 b) = _holding(h, s % 1000 + i);
            if (!v.sarrafRegistry.isCertified(f)) (who, from, bal) = (w, f, b);
        }
        if (bal == 0) return;
        address to = _s(t);
        for (uint256 i; i <= SARRAFS && !v.sarrafRegistry.isCertified(to); ++i) {
            to = _s(t % 100 + i);
        }
        amt = _bound(amt, 1, bal);
        uint256 total = v.pool.totalDeposits();
        bool ok = _as(who, address(v.pool), abi.encodeCall(v.pool.migrate, (from, to, amt)));
        if (ok && who != address(re)) assertEq(v.pool.totalDeposits(), total, "migrate changed deposits");
        _count("migrate", ok);
    }

    /// Find an (actor, tranche) pair with a balance, starting from the seeds.
    function _holding(uint256 h, uint256 s) internal view returns (address who, address sa, uint256 bal) {
        for (uint256 i; i < actors.length; ++i) {
            who = _a(h % 1000 + i);
            for (uint256 j; j <= SARRAFS; ++j) {
                sa = _s(s % 1000 + j);
                bal = v.iou.balanceOf(who, uint256(uint160(sa)));
                if (bal != 0) return (who, sa, bal);
            }
        }
    }

    // --------------------------------------------------------------- IOU moves

    function transfer(uint256 h, uint256 s, uint256 t, uint256 amt, bool batch) external tracked {
        (address who, address sa, uint256 bal) = _holding(h, s);
        if (bal == 0) return;
        amt = _bound(amt, 0, bal);
        bytes memory data;
        if (batch) {
            uint256[] memory ids = new uint256[](2);
            uint256[] memory amts = new uint256[](2);
            ids[0] = ids[1] = uint256(uint160(sa)); // duplicate id on purpose
            amts[0] = amt / 2;
            amts[1] = amt - amt / 2;
            data = abi.encodeCall(v.iou.safeBatchTransferFrom, (who, _a(t), ids, amts, ""));
        } else {
            data = abi.encodeCall(v.iou.safeTransferFrom, (who, _a(t), uint256(uint160(sa)), amt, ""));
        }
        _count("transfer", _as(who, address(v.iou), data));
    }

    function authTransfer(uint256 h, uint256 s, uint256 t, uint256 amt, bytes32 nonce) external tracked {
        (address who, address sa, uint256 bal) = _holding(h, s);
        if (bal == 0 || who == address(re)) return;
        bytes memory data = _auth(who, _a(t), uint256(uint160(sa)), _bound(amt, 1, bal), nonce);
        bool ok = _as(_a(h >> 16), address(v.iou), data);
        if (ok) {
            assertFalse(_as(_a(h >> 24), address(v.iou), data), "authorization replayed");
            ++calls["auth"];
        }
    }

    function _auth(address who, address to, uint256 id, uint256 amt, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        bytes32 d = AuthLib.transferAuthDigest(address(v.iou), who, to, id, amt, 0, type(uint256).max, nonce);
        (uint8 vv, bytes32 r, bytes32 ss) = vm.sign(pk[who], d);
        return abi.encodeWithSelector(
            v.iou.transferWithAuthorization.selector,
            who,
            to,
            id,
            amt,
            uint256(0),
            type(uint256).max,
            nonce,
            abi.encodePacked(r, ss, vv)
        );
    }

    // -------------------------------------------------- certification / members

    function evaluate(uint256 s) external {
        address a = _s(s);
        _count("evaluate", _as(a, address(v.sarrafRegistry), abi.encodeCall(v.sarrafRegistry.evaluate, ())));
    }

    function evaluateFor(uint256 s) external {
        _count(
            "evaluateFor",
            _as(maintainer, address(v.sarrafRegistry), abi.encodeCall(v.sarrafRegistry.evaluateFor, (_s(s))))
        );
    }

    /// Push a sarraf out the real way (floor rises above its TWAB, three low
    /// evaluations), so migration out of a failed tranche gets exercised.
    function decertify(uint256 s) external {
        address a = _s(s);
        if (s % 2 != 0 || !v.sarrafRegistry.isCertified(a)) return;
        this.deposit(2049, 500_000e6); // a plain holder (actor 8) lifts the floor
        for (uint256 i; i < 3; ++i) {
            vm.warp(vm.getBlockTimestamp() + 1 days);
            this.evaluateFor(s);
        }
    }

    /// Let the timelock run out, then execute.
    function treasuryRipe(uint256 amt, uint256 id) external {
        this.treasury(amt, id, false);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        this.treasury(amt, id, true);
    }

    function setAccepting(uint256 s, bool b) external {
        _as(_s(s), address(v.sarrafRegistry), abi.encodeCall(v.sarrafRegistry.setAccepting, (b || s % 4 != 0)));
    }

    function leaveOrRemove(uint256 h, uint256 s, bool remove) external {
        address a = _a(h);
        address sa = v.memberRegistry.sarrafOf(a);
        if (sa == address(0)) return;
        if (remove) _as(sa, address(v.memberRegistry), abi.encodeCall(v.memberRegistry.removeMember, (a)));
        else _count("leave", _as(a, address(v.memberRegistry), abi.encodeCall(v.memberRegistry.leave, (_s(s)))));
    }

    function armReentry(uint256 mode) external {
        address[] memory s = new address[](SARRAFS);
        for (uint256 i; i < SARRAFS; ++i) {
            s[i] = actors[i];
        }
        re.arm(mode % 64, s);
    }

    // --------------------------------------------------------- maintainer / time

    function pauseToggle(uint256 x) external {
        if (x % 5 != 0) return;
        if (v.guard.paused()) _as(maintainer, address(v.guard), abi.encodeCall(v.guard.unpause, ()));
        else _count("pause", _as(maintainer, address(v.guard), abi.encodeCall(v.guard.pause, ())));
    }

    function setCaps(uint256 who, uint256 cap, uint8 kind) external {
        cap = _bound(cap, 1, 1_000_000e6);
        bytes memory d;
        if (kind % 4 == 0) d = abi.encodeCall(v.guard.setDefaultWalletCap, (cap));
        else if (kind % 4 == 1) d = abi.encodeCall(v.guard.setDefaultSarrafCap, (cap));
        else if (kind % 4 == 2) d = abi.encodeCall(v.guard.setWalletCap, (_a(who), cap));
        else d = abi.encodeCall(v.guard.setSarrafCap, (_s(who), cap));
        _as(maintainer, address(v.guard), d);
    }

    function treasury(uint256 amt, uint256 id, bool doExecute) external {
        if (!doExecute) {
            uint256 r = v.fund.totalReserves();
            if (r == 0) return;
            _as(
                maintainer,
                address(v.treasury),
                abi.encodeCall(v.treasury.propose, (maintainer, uint96(_bound(amt, 1, r)), "x"))
            );
        } else {
            uint256 n = v.treasury.payoutCount();
            if (n == 0) return;
            uint256 f = usdt.balanceOf(address(v.fund));
            uint256 p = usdt.balanceOf(address(v.pool));
            uint256 pick = id % n;
            for (uint256 i; i < n; ++i) {
                uint256 readyAt = v.treasury.payoutOf((id % n + i) % n).readyAt;
                if (readyAt != 0 && readyAt <= vm.getBlockTimestamp()) {
                    pick = (id % n + i) % n;
                    break;
                }
            }
            bool ok = _as(_a(id), address(v.treasury), abi.encodeCall(v.treasury.execute, (pick)));
            gTreasuryPaid += f - usdt.balanceOf(address(v.fund));
            assertEq(usdt.balanceOf(address(v.pool)), p, "treasury touched the pool");
            _count("treasury", ok);
        }
    }

    function warp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + _bound(dt, 1, 3 days));
    }

    // ------------------------------------------------------------------- drain

    /// End of campaign: can every last unit leave the pool?
    function drainAll() external {
        re.arm(0, new address[](0));
        vm.warp(vm.getBlockTimestamp() + 8 days);
        vm.startPrank(maintainer);
        v.guard.setDefaultSarrafCap(type(uint256).max);
        for (uint256 j; j <= SARRAFS; ++j) {
            v.guard.setSarrafCap(_s(j), type(uint256).max);
        }
        vm.stopPrank();

        for (uint256 i; i < actors.length; ++i) {
            for (uint256 j; j < actors.length; ++j) {
                uint256 bal = v.iou.balanceOf(actors[i], uint256(uint160(actors[j])));
                if (bal != 0) {
                    assertTrue(
                        _as(actors[i], address(v.pool), abi.encodeCall(v.pool.redeem, (actors[j], bal))), "redeem stuck"
                    );
                }
            }
        }
        for (uint256 i; i < actors.length; ++i) {
            address a = actors[i];
            uint256 b = v.pool.backingOf(a);
            if (b == 0) continue;
            if (v.sarrafRegistry.isCertified(a)) {
                // Certified: below the floor the only exit is self-issue + redeem.
                address cur = v.memberRegistry.sarrafOf(a);
                if (cur != address(0) && cur != a) {
                    _as(cur, address(v.memberRegistry), abi.encodeCall(v.memberRegistry.removeMember, (a)));
                }
                if (cur != a) {
                    assertTrue(
                        _as(a, address(v.memberRegistry), abi.encodeCall(v.memberRegistry.addMember, (a))), "self-add"
                    );
                }
                assertTrue(_as(a, address(v.pool), abi.encodeCall(v.pool.issue, (a, b))), "self-issue");
                assertTrue(_as(a, address(v.pool), abi.encodeCall(v.pool.redeem, (a, b))), "self-redeem");
            } else {
                assertTrue(_as(a, address(v.pool), abi.encodeCall(v.pool.withdrawExcess, (b))), "withdraw stuck");
            }
        }
    }
}

/// forge-config: default.invariant.runs = 1000
/// forge-config: default.invariant.depth = 200
/// forge-config: default.invariant.fail-on-revert = false
/// forge-config: fork.invariant.runs = 48
/// forge-config: fork.invariant.depth = 150
/// forge-config: fork.invariant.fail-on-revert = false
contract ReserveInvariantTest is RedTeamBase {
    ReserveHandler internal h;

    function setUp() public {
        _deployStack();
        h = new ReserveHandler(v, usdt, forked, maintainer);
        // Three certified, accepting sarrafs to start from.
        for (uint256 i; i < 3; ++i) {
            h.deposit(3 * 256 * 0 + ((i) << 8) + 1, 100_000e6);
        }
        vm.warp(vm.getBlockTimestamp() + 7 days);
        for (uint256 i; i < 3; ++i) {
            h.evaluate(i);
            h.setAccepting(i, true);
        }
        targetContract(address(h));
        bytes4[] memory no = new bytes4[](1);
        no[0] = h.drainAll.selector;
        excludeSelector(FuzzSelector(address(h), no));
    }

    function invariant_reserve() public view {
        uint256 n = h.actorCount();
        uint256 sumB;
        uint256 sumO;
        uint256 sumBal;
        for (uint256 j; j < n; ++j) {
            address s = h.actors(j);
            uint256 supply = v.iou.balanceOf(address(v.fund), _tid(s));
            for (uint256 i; i < n; ++i) {
                supply += v.iou.balanceOf(h.actors(i), _tid(s));
            }
            assertEq(supply, v.pool.outstandingOf(s), "tranche supply != outstanding");
            assertGe(v.pool.backingOf(s), v.pool.outstandingOf(s), "under-backed tranche");
            sumB += v.pool.backingOf(s);
            sumO += v.pool.outstandingOf(s);
        }
        for (uint256 i; i < n; ++i) {
            sumBal += v.iou.totalBalanceOf(h.actors(i));
        }
        assertEq(sumBal, sumO, "totalBalanceOf drift");
        assertEq(sumB, v.pool.totalDeposits(), "sum backing != totalDeposits");
        assertEq(usdt.balanceOf(address(v.pool)), sumB, "pool USDT != book");
        assertEq(h.gIn() - h.gRedeemed(), usdt.balanceOf(address(v.pool)), "flow conservation");
        assertEq(usdt.balanceOf(address(v.fund)), v.fund.totalReserves(), "fund USDT != book");
        assertEq(h.gFees() - h.gTreasuryPaid(), v.fund.totalReserves(), "fee conservation");
    }

    /// The handler can actually reach migration (guards against a vacuous campaign).
    function test_handlerReachesMigrate() public {
        h.issue(0, 6, 5e6);
        h.decertify(0);
        h.decertify(0);
        h.migrate(6, 0, 1, 5e6);
        assertEq(h.calls("migrate"), 1, "migrate unreachable");
    }

    /// Nothing is permanently locked: from any reached state the pool empties.
    function afterInvariant() public {
        h.drainAll();
        assertEq(v.pool.totalDeposits(), 0, "locked backing");
        assertEq(usdt.balanceOf(address(v.pool)), 0, "locked USDT");
        if (vm.envOr("RT_LOG", false)) {
            bytes32[11] memory ops = [
                bytes32("deposit"),
                "withdraw",
                "issue",
                "redeem",
                "migrate",
                "transfer",
                "auth",
                "evaluateFor",
                "leave",
                "pause",
                "treasury"
            ];
            for (uint256 i; i < ops.length; ++i) {
                console2.log(string(abi.encodePacked(ops[i])), h.calls(ops[i]));
            }
            console2.log("reentries", h.re().reentries());
        }
    }
}
