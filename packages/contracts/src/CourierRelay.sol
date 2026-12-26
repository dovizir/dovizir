// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

/// The v1 IouToken surface the relay uses (ERC-1155 + v1 extras). The relay is
/// an ERC-1155 OPERATOR: it moves a payer's hawala only after that payer has
/// opted in with `setApprovalForAll(relay, true)` AND signed an authorization.
interface ICourierIou {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
    function balanceOf(address account, uint256 id) external view returns (uint256);
    function totalBalanceOf(address account) external view returns (uint256);
    function isApprovedForAll(address account, address operator) external view returns (bool);
    function guard() external view returns (address);
    function canReceive(address to, uint256 amount) external view returns (bool);
}

interface ICourierGuard {
    function walletCapOf(address account) external view returns (uint256);
    function sarrafRegistry() external view returns (address);
}

interface ICourierCertification {
    function isCertified(address sarraf) external view returns (bool);
}

/// @title CourierRelay — v1.1 courier mode (offline-signed, relayed later)
/// @notice The payer, offline, signs a `CourierTransfer` (EIP-712) moving
/// `amount` of tranche `id` to `to`. Anyone holding the signed note — the
/// payee, or any courier — relays it once connectivity returns.
///
/// Binding (what a relayer can NOT change):
///  - payee and amount and tranche: all three are inside the signed struct, so
///    a front-runner who copies a note can only deliver the same money to the
///    same payee (the relay has no `to` argument of its own);
///  - chain and contract: EIP-712 domain {name "Dovizir Courier", version "1",
///    chainId, verifyingContract = this relay}; a note cannot be replayed on
///    another chain, another relay, or IouToken's own EOA-only
///    transferWithAuthorization (different domain AND typehash);
///  - once: a random 32-byte nonce per payer, consumed on relay or cancel.
///
/// Signatures: EOAs (65-byte r‖s‖v, low-s), deployed smart accounts via
/// ERC-1271 (Coinbase Smart Wallet passkeys), and not-yet-deployed accounts
/// via ERC-6492 — the wrapped factory call is executed ONLY against the pinned
/// Coinbase Smart Wallet factory (an arbitrary factory call from this contract
/// would be an arbitrary call from an approved ERC-1155 operator).
///
/// Not a guarantee of funds: a note is a PROMISE until relayed. Two notes over
/// the same balance both verify offline; the second fails at relay with
/// insufficient balance. IouToken's no-words holding limit applies at relay
/// time too; the relay is an operator, never a holder, so it needs no
/// exemption from that limit. Caps are enforced by IouToken's ProtocolGuard at relay
/// time (a payee already at its wallet cap cannot receive; nothing moves and
/// the note stays relayable until it expires).
contract CourierRelay {
    struct Authorization {
        address from;
        address to;
        uint256 id;
        uint256 amount;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
    }

    enum State {
        Unused,
        Relayed,
        Canceled
    }

    /// Time-free relay checks (ERC-7562: the paymaster calls this during
    /// validation, where TIMESTAMP is banned — time is enforced through the
    /// paymaster's validUntil/validAfter and again in {relay}). Signature
    /// validity is NOT checked here.
    enum Preflight {
        Ok,
        NonceUsed,
        BadParties,
        ZeroAmount,
        BadWindow,
        NotOptedIn,
        InsufficientBalance,
        WalletCap,
        RecoveryWords
    }

    bytes32 public constant COURIER_TYPEHASH = keccak256(
        "CourierTransfer(address from,address to,uint256 id,uint256 amount,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant NAME_HASH = keccak256("Dovizir Courier");
    bytes32 internal constant VERSION_HASH = keccak256("1");
    bytes32 internal constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;
    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;
    uint256 internal constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// Longest a note may stay relayable. Bounds a payer's standing liability
    /// for a lost or forgotten note.
    uint256 public constant MAX_VALIDITY = 30 days;

    ICourierIou public immutable iou;
    /// The only factory an ERC-6492 signature may call (Coinbase Smart Wallet).
    address public immutable accountFactory;
    uint256 internal immutable _chainId;
    bytes32 internal immutable _domainSeparator;

    mapping(address => mapping(bytes32 => State)) public stateOf;

    event CourierTransfer(
        address indexed from, address indexed to, bytes32 indexed nonce, uint256 id, uint256 amount, address relayer
    );
    event AuthorizationCanceled(address indexed from, bytes32 indexed nonce);

    constructor(ICourierIou iou_, address accountFactory_) {
        require(address(iou_) != address(0) && accountFactory_ != address(0), "Courier: zero address");
        iou = iou_;
        accountFactory = accountFactory_;
        _chainId = block.chainid;
        _domainSeparator = _buildDomainSeparator();
    }

    // ------------------------------------------------------------------ relay

    /// @notice Settle a signed note. Callable by anyone; funds can only go to
    /// the signed payee.
    function relay(Authorization calldata a, bytes calldata signature) external {
        require(block.timestamp > a.validAfter, "Courier: not yet valid");
        require(block.timestamp < a.validBefore, "Courier: expired");
        require(a.validBefore - a.validAfter <= MAX_VALIDITY, "Courier: window too long");
        require(a.to != address(0) && a.to != a.from, "Courier: bad parties");
        require(a.amount != 0, "Courier: zero amount");
        require(stateOf[a.from][a.nonce] == State.Unused, "Courier: authorization used");
        require(_isValidSignature(a.from, hashAuthorization(a), signature), "Courier: invalid signature");

        stateOf[a.from][a.nonce] = State.Relayed; // effects before the transfer (receiver hook)
        emit CourierTransfer(a.from, a.to, a.nonce, a.id, a.amount, msg.sender);
        iou.safeTransferFrom(a.from, a.to, a.id, a.amount, "");
    }

    /// @notice Payer voids one of its own unrelayed notes (e.g. a note lost
    /// before delivery). Note for payees: a payer can always do this — or
    /// simply spend the balance — which is why a note is a promise.
    function cancelAuthorization(bytes32 nonce) external {
        require(stateOf[msg.sender][nonce] == State.Unused, "Courier: authorization used");
        stateOf[msg.sender][nonce] = State.Canceled;
        emit AuthorizationCanceled(msg.sender, nonce);
    }

    // ------------------------------------------------------------------ views

    /// EIP-3009-compatible: true once relayed or canceled.
    function authorizationState(address from, bytes32 nonce) external view returns (bool) {
        return stateOf[from][nonce] != State.Unused;
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _chainId ? _domainSeparator : _buildDomainSeparator();
    }

    function hashAuthorization(Authorization calldata a) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(COURIER_TYPEHASH, a.from, a.to, a.id, a.amount, a.validAfter, a.validBefore, a.nonce)
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// Would {relay} move the money right now, signature and clock aside?
    /// Reads only — no TIMESTAMP — so a staked paymaster may call it in validation.
    function preflight(Authorization calldata a) external view returns (Preflight) {
        if (stateOf[a.from][a.nonce] != State.Unused) return Preflight.NonceUsed;
        if (a.to == address(0) || a.to == a.from) return Preflight.BadParties;
        if (a.amount == 0) return Preflight.ZeroAmount;
        if (a.validBefore <= a.validAfter || a.validBefore - a.validAfter > MAX_VALIDITY) {
            return Preflight.BadWindow;
        }
        if (!iou.isApprovedForAll(a.from, address(this))) return Preflight.NotOptedIn;
        if (iou.balanceOf(a.from, a.id) < a.amount) return Preflight.InsufficientBalance;
        address guard = iou.guard();
        if (guard != address(0)) {
            address registry = ICourierGuard(guard).sarrafRegistry();
            if (!ICourierCertification(registry).isCertified(a.to)) {
                // amount <= payer balance <= supply: no overflow.
                if (iou.totalBalanceOf(a.to) + a.amount > ICourierGuard(guard).walletCapOf(a.to)) {
                    return Preflight.WalletCap;
                }
            }
        }
        // No recovery words, under 1,000 (IouToken; no sarraf exemption).
        if (!iou.canReceive(a.to, a.amount)) return Preflight.RecoveryWords;
        return Preflight.Ok;
    }

    // ------------------------------------------------------------- signatures

    function _isValidSignature(address signer, bytes32 digest, bytes calldata sig) internal returns (bool) {
        uint256 n = sig.length;
        if (n >= 32 && bytes32(sig[n - 32:]) == ERC6492_MAGIC) {
            (address factory, bytes memory factoryCalldata, bytes memory inner) =
                abi.decode(sig[:n - 32], (address, bytes, bytes));
            if (signer.code.length == 0) {
                require(factory == accountFactory, "Courier: unknown factory");
                (bool ok,) = factory.call(factoryCalldata);
                require(ok && signer.code.length != 0, "Courier: account not deployed");
            }
            return _isValid1271(signer, digest, inner);
        }
        if (signer.code.length != 0) {
            if (_isValid1271(signer, digest, sig)) return true;
            // EIP-7702-delegated EOAs have code but sign with their key. No one
            // holds a key for a real contract's address, so this is safe.
        }
        return _isValidEoa(signer, digest, sig);
    }

    function _isValid1271(address signer, bytes32 digest, bytes memory sig) internal view returns (bool) {
        (bool ok, bytes memory ret) = signer.staticcall(abi.encodeWithSelector(ERC1271_MAGIC, digest, sig));
        return ok && ret.length >= 32 && bytes4(abi.decode(ret, (bytes32))) == ERC1271_MAGIC;
    }

    function _isValidEoa(address signer, bytes32 digest, bytes calldata sig) internal pure returns (bool) {
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) return false;
        address got = ecrecover(digest, v, r, s);
        return got != address(0) && got == signer;
    }

    function _buildDomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }
}
