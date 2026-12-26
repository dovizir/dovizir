// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

/// @title MockUsdt — 6-decimal mock ERC-20 with an OPEN mint (test/acceptance only)
/// @notice Satisfies IMockUsdt from the referee's IAcceptanceDeployer: standard
/// ERC-20 surface, `decimals() == 6`, `mint(address,uint256)` callable by any
/// address so test suites can fund arbitrary actors. Never deploy to a real
/// network as money.
contract MockUsdt {
    string public constant name = "Mock USDT";
    string public constant symbol = "mUSDT";
    uint8 public constant decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    /// EIP-3009 as Tether's USDT on Celo offers it (bytes signature, ERC-1271
    /// for contract accounts): the paymaster's USDT top-up needs it.
    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external {
        require(to == msg.sender, "MockUsdt: caller must be the payee");
        require(block.timestamp > validAfter && block.timestamp < validBefore, "MockUsdt: not valid now");
        require(!authorizationState[from][nonce], "MockUsdt: authorization used");
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                from,
                to,
                value,
                validAfter,
                validBefore,
                nonce
            )
        );
        _requireSigned(from, keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), signature);
        authorizationState[from][nonce] = true;
        _transfer(from, to, value);
    }

    function _requireSigned(address signer, bytes32 digest, bytes calldata sig) internal view {
        if (signer.code.length != 0) {
            (bool ok, bytes memory ret) =
                signer.staticcall(abi.encodeWithSignature("isValidSignature(bytes32,bytes)", digest, sig));
            require(ok && ret.length == 32 && abi.decode(ret, (bytes4)) == 0x1626ba7e, "MockUsdt: bad signature");
        } else {
            require(
                sig.length == 65
                    && ecrecover(digest, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == signer,
                "MockUsdt: bad signature"
            );
        }
    }

    /// @notice OPEN mint — intentionally unpermissioned (referee requirement).
    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "MockUsdt: insufficient allowance");
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "MockUsdt: insufficient balance");
        unchecked {
            balanceOf[from] -= amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
