// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ISealedIou {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
}

interface ISealedMembers {
    function sarrafOf(address member) external view returns (address);
}

interface ISealedSarrafs {
    function isCertified(address sarraf) external view returns (bool);
}

/// @title SealedPay — pay somebody without being told their address
/// @notice The payer knows a handle, not an account. The directory server gives
/// the payer's phone a SEAL: a hash over the recipient, a random salt, the
/// payer, the token id, the amount, the chain and this contract. The payer
/// sends hawala here with that seal; whoever knows what is inside opens it, and
/// the contract pays exactly the account that was sealed.
///
///  - The money can go to two places only: the sealed account, or back to the
///    payer. No role, the server and the maintainer included, can name another.
///  - Until {REFUND_AFTER} the seal may be opened; from then on it may not, and
///    ANYONE may send the money back to the payer. No server is needed for that.
///  - The {opener} may send the money back earlier (when it can see that the
///    account would refuse it, opening would publish the address for nothing).
///  - If the sealed account refuses the hawala while the seal is opened (a
///    holding limit, a cap, a contract that says no) the payer gets it back in
///    the same transaction.
///  - While the protocol is paused nothing moves; the money waits here.
///
/// What it does not hide: opening writes the recipient on the public chain, so
/// a payer who HAS paid can look it up afterwards. And the contract cannot know
/// whether a seal was made for the right person: that is the server's word.
///
/// Opening needs only the knowledge of the seal's contents. {opener} is the
/// account whose opening and returning {StepRouter} lets the payer's sarraf pay
/// the gas of, and the only one that may return money early.
contract SealedPay {
    bytes32 public constant SEAL_TYPEHASH = keccak256(
        "DovizirSeal(uint256 chainId,address contract,address payer,uint256 id,uint256 amount,address to,bytes32 salt)"
    );

    /// How long a seal may be opened; after it the payer can take the money back.
    uint256 public constant REFUND_AFTER = 10 minutes;
    /// Gas the delivery always gets. A caller who sends less is refused, so
    /// nobody can starve a good payment into a refund. A Coinbase Smart Wallet
    /// needs 105,000 at most (SealedPay.fork.t.sol). If the delivery fails and
    /// the rest (117,000) is not enough to return the money, the whole call is
    /// undone and the payment goes on waiting.
    uint256 public constant DELIVER_GAS = 155_000;

    /// See {stateOf}.
    uint96 internal constant DELIVERED = 1;
    uint96 internal constant RETURNED = 2;

    ISealedIou public immutable iou;
    ISealedMembers public immutable members;
    ISealedSarrafs public immutable sarrafs;
    address public immutable maintainer;

    /// The server's account: has no power over where money goes (see above).
    address public opener;

    /// One slot per payment, by {keyOf}: payer, tranche and amount are in the key.
    struct Payment {
        uint96 state; // {stateOf}
        address sarraf; // whose customer the payer was when it paid; zero: nobody's
    }
    mapping(bytes32 => Payment) internal _payments;

    event Paid(address indexed payer, bytes32 indexed seal, uint256 id, uint256 amount, uint256 refundAt);
    event Delivered(address indexed payer, bytes32 indexed seal, address indexed to);
    event Returned(address indexed payer, bytes32 indexed seal);
    event OpenerSet(address indexed opener);

    constructor(
        ISealedIou iou_,
        ISealedMembers members_,
        ISealedSarrafs sarrafs_,
        address maintainer_,
        address opener_
    ) {
        require(
            address(iou_) != address(0) && address(members_) != address(0) && address(sarrafs_) != address(0)
                && maintainer_ != address(0),
            "Sealed: zero address"
        );
        iou = iou_;
        members = members_;
        sarrafs = sarrafs_;
        maintainer = maintainer_;
        opener = opener_;
        emit OpenerSet(opener_);
    }

    /// @notice Replace the server's account (a lost or stolen key). Zero: none.
    function setOpener(address opener_) external {
        require(msg.sender == maintainer, "Sealed: not maintainer");
        opener = opener_;
        emit OpenerSet(opener_);
    }

    // ------------------------------------------------------------------ views

    /// @notice What the server computes and the payer pays to.
    function sealOf(address payer, uint256 id, uint256 amount, address to, bytes32 salt)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(SEAL_TYPEHASH, block.chainid, address(this), payer, id, amount, to, salt));
    }

    /// @notice Where a payment is kept. The payer is part of it, so nobody can
    /// use up somebody else's seal by paying to it first.
    function keyOf(address payer, uint256 id, uint256 amount, bytes32 seal) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, id, amount, seal));
    }

    /// @notice 0 = never paid, 1 = delivered, 2 = returned, otherwise the time
    /// from which it is refundable (and no longer openable).
    function stateOf(bytes32 key) public view returns (uint256) {
        return _payments[key].state;
    }

    /// @notice {stateOf} for many payments in one call.
    function statesOf(bytes32[] calldata keys) external view returns (uint256[] memory states) {
        states = new uint256[](keys.length);
        for (uint256 i; i < keys.length; ++i) states[i] = stateOf(keys[i]);
    }

    // -------------------------------------------------------------------- pay

    /// @notice Paying: `safeTransferFrom(payer, this, id, amount, abi.encode(seal))`.
    /// Any other way of sending hawala here is refused, so none is ever stuck.
    function onERC1155Received(address operator, address from, uint256 id, uint256 amount, bytes calldata data)
        external
        returns (bytes4)
    {
        require(msg.sender == address(iou), "Sealed: not the hawala token");
        require(operator == from && data.length == 32 && amount != 0, "Sealed: not a payment");
        bytes32 seal = bytes32(data);
        bytes32 key = keyOf(from, id, amount, seal);
        require(stateOf(key) == 0, "Sealed: already used");
        uint256 refundAt = block.timestamp + REFUND_AFTER;
        _payments[key] = Payment(uint96(refundAt), members.sarrafOf(from));
        emit Paid(from, seal, id, amount, refundAt);
        return this.onERC1155Received.selector;
    }

    // ------------------------------------------------------------------- open

    /// @notice Pays the sealed account. Anyone who knows the contents may call.
    function open(address payer, uint256 id, uint256 amount, address to, bytes32 salt) external {
        bytes32 seal = sealOf(payer, id, amount, to, salt);
        bytes32 key = keyOf(payer, id, amount, seal);
        uint256 refundAt = stateOf(key);
        require(refundAt > RETURNED, "Sealed: nothing to open");
        require(block.timestamp < refundAt, "Sealed: too late");
        _payments[key].state = DELIVERED; // before any call out
        // A call is given at most 63/64 of what is left after its own cost (under 5,000).
        require(gasleft() * 63 / 64 >= DELIVER_GAS + 5_000, "Sealed: more gas");
        try iou.safeTransferFrom{gas: DELIVER_GAS}(address(this), to, id, amount, "") {
            emit Delivered(payer, seal, to);
        } catch {
            _giveBack(key, payer, id, amount, seal);
        }
    }

    /// @notice Sends the money back to the payer: anyone, once the time to open
    /// it has passed; the {opener} at any time.
    function refund(address payer, uint256 id, uint256 amount, bytes32 seal) external {
        bytes32 key = keyOf(payer, id, amount, seal);
        uint256 refundAt = stateOf(key);
        require(refundAt > RETURNED, "Sealed: nothing to return");
        require(block.timestamp >= refundAt || msg.sender == opener, "Sealed: too early");
        _giveBack(key, payer, id, amount, seal);
    }

    /// @dev If the payer's account cannot take it now (it has since reached the
    /// limit of an account without recovery words, say), this reverts and the
    /// payment stays here until it can.
    function _giveBack(bytes32 key, address payer, uint256 id, uint256 amount, bytes32 seal) internal {
        _payments[key].state = RETURNED;
        emit Returned(payer, seal);
        iou.safeTransferFrom(address(this), payer, id, amount, "");
    }

    // -------------------------------------------------------- who pays the gas

    /// @notice For {StepRouter}: is `data` a step `who` may take right now, on
    /// which payment, and whose tank should pay ({gasPayerOf}). Zero payer: not one.
    ///  - {opener}: open (with the right contents, in time), or return;
    ///  - the payer: take the money back once it is due.
    function stepOf(address who, bytes calldata data)
        external
        view
        returns (bytes32 key, address payer, address sarraf, bool former)
    {
        if (data.length < 4) return (0, address(0), address(0), false);
        bytes4 sel = bytes4(data);
        uint256 id;
        uint256 amount;
        bytes32 seal;
        bool opening = sel == this.open.selector;
        if (opening && data.length == 164) {
            address to;
            bytes32 salt;
            (payer, id, amount, to, salt) = abi.decode(data[4:], (address, uint256, uint256, address, bytes32));
            seal = sealOf(payer, id, amount, to, salt);
        } else if (sel == this.refund.selector && data.length == 132) {
            (payer, id, amount, seal) = abi.decode(data[4:], (address, uint256, uint256, bytes32));
        } else {
            return (0, address(0), address(0), false);
        }
        key = keyOf(payer, id, amount, seal);
        uint256 refundAt = stateOf(key);
        bool due = block.timestamp >= refundAt;
        bool may = who != address(0) && refundAt > RETURNED
            && (opening ? who == opener && !due : who == opener || (who == payer && due));
        if (!may) return (0, address(0), address(0), false);
        (sarraf, former) = gasPayerOf(key, payer);
    }

    /// @notice Whose tank should pay for the steps of a payment, if the payer's
    /// own does not cover them ({StepRouter} looks at that first): a certified
    /// sarraf's own, whoever has added it as a customer; else the payer's
    /// sarraf. If the payer has left its sarraf since: the one whose customer
    /// it was when it paid (`former`: {StepRouter} pays few of those a day).
    /// Zero: no sarraf.
    function gasPayerOf(bytes32 key, address payer) public view returns (address sarraf, bool former) {
        if (sarrafs.isCertified(payer)) return (payer, false);
        sarraf = members.sarrafOf(payer);
        if (sarraf != address(0)) return (sarraf, false);
        return (_payments[key].sarraf, true);
    }
}
