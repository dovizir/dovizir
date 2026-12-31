// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TomanBase} from "./TomanEscrow.t.sol";
import {TomanEscrow} from "../src/TomanEscrow.sol";

/// EIP-2935's history contract as Celo runs it: the hash of a block within
/// its window, else a revert.
contract MockHashHistory {
    mapping(uint256 => bytes32) public h;

    function put(uint256 n, bytes32 v) external {
        h[n] = v;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        bytes32 v = h[abi.decode(data, (uint256))];
        require(v != 0);
        return abi.encode(v);
    }
}

/// Verification of PR #131: a party who lets the committed hash lapse gets a
/// reroll. Past the opcode's 256 blocks the hash is read from EIP-2935's
/// history (8191 blocks on Celo), so a lapse no longer rerolls after ~4 minutes.
contract TomanEscrowDrawTest is TomanBase {
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;

    function _openDispute() internal returns (uint256 id, uint256 at) {
        _optIn(4);
        id = _shopSale(100e6);
        _sent(id, 0, rep1);
        vm.prank(cust);
        escrow.dispute(id, 0, 1, bytes32(0));
        at = escrow.partOf(id, 0).drawBlock;
    }

    function _etchHistory() internal returns (MockHashHistory) {
        vm.etch(HISTORY, address(new MockHashHistory()).code);
        return MockHashHistory(HISTORY);
    }

    function test_lapsedHash_isReadFromHistory_noReroll() public {
        (uint256 id, uint256 at) = _openDispute();
        _etchHistory().put(at, keccak256("the committed block"));
        vm.roll(at + 300); // the BLOCKHASH opcode no longer has it
        assertEq(blockhash(at), bytes32(0));
        vm.prank(outsider);
        escrow.drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.drawBlock, 0, "drawn, not recommitted");
        assertTrue(p.judge1 != address(0) && p.judge2 != address(0), "two judges");
    }

    /// The same committed hash gives the same judges, whenever it is drawn.
    function test_historyDraw_equalsTheDrawItWouldHaveBeen() public {
        (uint256 id, uint256 at) = _openDispute();
        vm.roll(at + 1);
        bytes32 h = blockhash(at);
        uint256 snap = vm.snapshotState();
        vm.prank(outsider);
        escrow.drawJudges(id, 0);
        address j1 = escrow.partOf(id, 0).judge1;
        vm.revertToState(snap);
        _etchHistory().put(at, h);
        vm.roll(at + 5000);
        vm.prank(outsider);
        escrow.drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).judge1, j1, "waiting changes nothing");
    }

    function test_pastTheHistoryWindow_recommits() public {
        (uint256 id, uint256 at) = _openDispute();
        _etchHistory().put(at, keccak256("old"));
        vm.roll(at + 8192);
        vm.prank(outsider);
        escrow.drawJudges(id, 0);
        TomanEscrow.Part memory p = escrow.partOf(id, 0);
        assertEq(p.drawBlock, block.number + 1, "recommitted");
        assertEq(p.judge1, address(0));
    }

    /// A chain without EIP-2935 (no code there) keeps the 256-block rule.
    function test_noHistoryContract_recommitsAfter256() public {
        (uint256 id, uint256 at) = _openDispute();
        vm.roll(at + 300);
        vm.prank(outsider);
        escrow.drawJudges(id, 0);
        assertEq(escrow.partOf(id, 0).drawBlock, block.number + 1, "recommitted");
    }
}
