// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployV1} from "../script/DeployV1.s.sol";

/// @notice What run() asks of the environment before it deploys to a public
/// chain. One test, in order: the environment belongs to the whole process.
contract DeployV1RunTest is Test {
    uint256 internal constant DEPLOYER_KEY = 0xD0;
    bytes internal constant REFUSED = "DeployV1: BUSINESS_APPROVER must be set and be its own wallet";

    function _set(string memory name, address a) internal {
        vm.setEnv(name, vm.toString(a));
    }

    function _refused(DeployV1 dep, address approver) internal {
        _set("BUSINESS_APPROVER", approver);
        vm.expectRevert(REFUSED);
        dep.run();
    }

    function test_publicChain_needsABusinessApproverOfItsOwn() public {
        address maintainer = makeAddr("maintainer");
        address recoverer = makeAddr("recovery signer");
        address approver = makeAddr("business approver");
        vm.setEnv("PRIVATE_KEY", vm.toString(DEPLOYER_KEY));
        _set("MAINTAINER", maintainer);
        _set("RECOVERY_SIGNER", recoverer);

        vm.chainId(11142220); // Celo Sepolia: the one with its own test token
        DeployV1 dep = new DeployV1();
        uint256[5] memory chains = [uint256(42220), 8453, 84532, 42161, 11142220];
        for (uint256 i; i < chains.length; ++i) {
            vm.chainId(chains[i]);
            _refused(dep, address(0)); // the same as leaving it out
            _refused(dep, maintainer);
            _refused(dep, vm.addr(DEPLOYER_KEY));
            _refused(dep, recoverer);
        }

        // With its own wallet the deployment names it, and the slot is taken:
        // the deployer has no say in it afterwards.
        _set("BUSINESS_APPROVER", approver);
        DeployV1.V1 memory v = dep.run();
        assertEq(v.sarrafRegistry.businessApprover(), approver, "named by the deployment");
        vm.prank(v.deployer);
        vm.expectRevert(bytes("SarrafRegistry: already initialized"));
        v.sarrafRegistry.initBusinessApprover(v.deployer);
        vm.prank(maintainer);
        vm.expectRevert(bytes("SarrafRegistry: approver is the maintainer"));
        v.sarrafRegistry.setBusinessApprover(maintainer);
    }
}
