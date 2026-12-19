// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArmBase} from "./ArmBase.sol";
import {HandleRegistry} from "../src/HandleRegistry.sol";

/// Handles: customers pay "golestan-bakery", never a wallet address. A
/// handle that silently changes owner would redirect every printed sticker,
/// so a handle, once released or revoked, is retired forever.
contract HandleRegistryTest is ArmBase {
    HandleRegistry internal handles;
    address internal shop = makeAddr("shop");

    function setUp() public override {
        super.setUp();
        handles = new HandleRegistry(registry);
        _certify(sarrafA);
        _addMember(sarrafA, shop);
        _addMember(sarrafA, memberA1);
    }

    function test_member_claims_andAnyoneResolves() public {
        vm.prank(shop);
        handles.claim("golestan-bakery");
        assertEq(handles.resolve("golestan-bakery"), shop);
        assertEq(handles.handleOf(shop), "golestan-bakery");
    }

    function test_nonMember_cannotClaim() public {
        vm.prank(outsider);
        vm.expectRevert(bytes("Handle: not a member"));
        handles.claim("free-money");
    }

    function test_taken_cannotBeClaimedAgain() public {
        vm.prank(shop);
        handles.claim("bakery");
        vm.prank(memberA1);
        vm.expectRevert(bytes("Handle: unavailable"));
        handles.claim("bakery");
    }

    function test_oneHandlePerAccount() public {
        vm.startPrank(shop);
        handles.claim("bakery");
        vm.expectRevert(bytes("Handle: account has a handle"));
        handles.claim("bakery-two");
        vm.stopPrank();
    }

    function test_released_isRetiredForever_neverRedirects() public {
        vm.prank(shop);
        handles.claim("bakery");
        vm.prank(shop);
        handles.release();
        assertEq(handles.resolve("bakery"), address(0), "old stickers stop resolving");
        assertEq(handles.handleOf(shop), "");
        vm.prank(memberA1);
        vm.expectRevert(bytes("Handle: unavailable"));
        handles.claim("bakery");
        // the shop itself may take a NEW handle
        vm.prank(shop);
        handles.claim("bakery-2");
        assertEq(handles.resolve("bakery-2"), shop);
    }

    function test_ownSarraf_canRevoke_otherSarrafCannot() public {
        _certify(sarrafB);
        vm.prank(memberA1);
        handles.claim("golestan"); // impersonating the sarraf's brand

        vm.prank(sarrafB);
        vm.expectRevert(bytes("Handle: not the member's sarraf"));
        handles.revoke(memberA1);

        vm.prank(sarrafA);
        handles.revoke(memberA1);
        assertEq(handles.resolve("golestan"), address(0));
        vm.prank(shop);
        vm.expectRevert(bytes("Handle: unavailable"));
        handles.claim("golestan");
    }

    function test_validation() public {
        string[9] memory bad = ["ab", "Bakery", "-bakery", "bakery-", "bak ery", "bak_ery",
            "abcdefghijklmnopqrstuvwxyz0123456", unicode"bäckerei", "bak--ery"];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(shop);
            vm.expectRevert(bytes("Handle: invalid"));
            handles.claim(bad[i]);
        }
        vm.prank(shop);
        handles.claim("abc-123"); // 3..32 of [a-z0-9-], no edge or double hyphen
    }

    function test_releaseWithoutHandle_reverts() public {
        vm.prank(shop);
        vm.expectRevert(bytes("Handle: none"));
        handles.release();
    }

    /// Review F6: a handle orphaned by removeMember (no sarraf can revoke it)
    /// stops resolving, so payments cannot go to a removed account.
    function test_F6_orphanedHandle_stopsResolving() public {
        vm.prank(shop);
        handles.claim("golestan");
        vm.prank(sarrafA);
        registry.removeMember(shop);
        assertEq(handles.resolve("golestan"), address(0));
        vm.prank(sarrafA);
        registry.addMember(shop); // re-added: resolves again, and is revocable again
        assertEq(handles.resolve("golestan"), shop);
    }
}
