# Toman escrow

`TomanEscrow.sol`: hawala waits here while toman is on its way between a
customer and a sarraf's representative. It moves when the side that receives
the toman says it arrived, when that side says nothing for three days after the
payer gave a receipt and its number (see "Silence"), when a second sarraf
divides it, or when both sides sign the same split. `StepRouter.sol` lets the paymaster sponsor a party's
deadline-bound steps here as it already does for the shop escrow.

## One deal, four flows

A deal has an owner of the hawala, a tranche, and 1 to 12 parts (so funding the largest deal fits one sponsored call). Each part
has an amount, a payer (sends the toman), a confirmer (receives it and says so)
and a payee (gets the hawala).

| Flow | Funded by | Payer | Confirmer | Payee |
|---|---|---|---|---|
| 1 sale at a representative | customer (`kind 1`) | representative | customer | sarraf, or the representative for its own toman |
| 2 purchase at a representative | the representative's float (`openFromFloat`) | customer | representative | customer |
| 3 large sale | customer (`kind 1`, finish time) | representatives, assigned by the sarraf | customer | sarraf |
| 4 large purchase | sarraf (`kind 2`, finish time) | customer | representative or sarraf | customer |

Funding is one hawala transfer to the escrow with
`data = abi.encode(uint8 kind, address other, uint256 finish, Leg[] legs)`.
`finish = 0` is a shop sale (15 minutes); otherwise 15 minutes to 7 days (the
app turns 5 working days into a date). `kind 3` puts hawala in a
representative's float; the sarraf takes back what is not in a deal with
`withdrawFloat`. A float deal reserves the amount for 15 minutes.

Representatives are the sarraf's own: a sale's payers and a purchase's
confirmers must be the deal's sarraf or its members, and so must a float's
holder. The customer's sarraf at the time the deal opens (its last one, if it
has none then) is stored with the deal. Neither that sarraf, nor
the customer's sarraf now, nor one that ever removed the customer, is drawn to
judge it (see "Judges").

A sarraf may send its own tranche here (the ReservePool's `handOutEscrow`),
but the escrow only pays it to the sarraf's own members: a sale with one's own
tranche is refused, and a purchase or float deal names a member as customer.

In a sale the deal's sarraf may split an unassigned part (`splitPart`) and give
a waiting part to another representative (`assignPayer`), e.g. after a decline.

### Flow 2 in the app

The indexer (`toman-purchase-routes.ts`) checks every rule before the
representative holds anything: the customer's name checked by their own sarraf,
the float left after other open requests, the representative's receive room
and ceiling, its ways (کارتخوان only after it signed both risks), the
customer's کارتخوان day limit, one transfer's bank limit, five پل a day into
one account. The representative's app then sends `openFromFloat` (the call
data comes from the indexer, with `cash` set for a cash purchase) and links the deal from its own `Funded` event.
The customer taps "I paid" (`markSent`, with the receipt's and tracking code's
hashes; the app asks for both for a کارتخوان slip or transfer, and for none
with cash); the representative
ticks that the payer's name is the customer's checked name and confirms
(`confirm`, allowed before or after "I paid"). A transfer from another name is
sent back, and the representative records the return with its receipt's picture
and کد پیگیری. That record is only the representative's word. The customer's app
shows it and asks them to look in their bank: if the money is back they let the
hawala go (`returnToOwner`); if it is not, "I paid" still works, and the
representative must then answer "received" or "not received" (judges decide a
dispute, with both records in front of them). If the customer does neither, the
15 minutes run out and `settle` returns the hawala to the float. Every receipt into a representative's account counts toward that
account's receive limits; every payment out (a transfer sent back, a handover)
toward its send limits.

### Flows 3 and 4 in the app (large orders)

A large order is with the customer's own sarraf (`toman-order-routes.ts`,
records in `toman-orders.ts`), up to the largest toman deal (10,000 USDT, 20,000
per 7 days, the same `checkTomanDeal`). The customer asks with its شبا (flow 3;
پل, پایا and ساتنا need one) or the one or two accounts it pays from (flow 4),
kept encrypted. The sarraf's desk gets a suggested split (`splitOverDays` in
`toman-split.ts`): ready-to-pay toman only, fewest parts, branches before shops,
the sarraf's own account as a branch, every bank limit on each day up to the
promised finish time (each day's limits start again; the plan's own transfers
carry into the month and into each representative's toman), and no method
that would arrive after it. Any shortfall is shown and refused before a firm
price. The sarraf may edit the split (checked again by `planViolationsOverDays`)
and gives the firm rate with a finish time of at most five working days (never
past the escrow's 7 days). The parts' toman is reserved (and counted against
each account's limits) from the quote on, like a QR sale's.

Flow 3: the customer accepts by funding kind 1 (each leg: payer = the
representative, payee = the sarraf) within 15 minutes. Each representative
then has 30 minutes (`partAcceptSeconds`) to accept its part; a declined (or
unanswered) part goes back to the sarraf, whose desk asks the indexer for a new
split of that part among the others and sends it (`assignPayer`, or
`assignPayer(0)` + `splitPart` + `assignPayer` for more than one), or gives it
back (`assignPayer(0)` + `returnToOwner`). The indexer moves a part to its new
representative only once the escrow shows it. Only an accepted payer is shown
the customer's شبا. Each part is paid with its own receipt and tracking number
(one use across every flow), `markSent`, and the customer confirms each part as
it arrives; a part paid out to the sarraf is the representative's co-signed
`pay` entry. A part not paid goes back (by its payer, or `settle` after the
finish time): the hawala is divided by what arrived.

Flow 4: the firm price is the sarraf funding kind 2 (each leg: confirmer = the
representative) within 15 minutes. Representatives' receiving accounts need a
stored card or شبا (encrypted, shown only to the customer paying that part).
The customer pays each part from the account the plan names, with a receipt;
the representative checks its bank and that the name is the customer's checked
name, and confirms: that toman is a `receive` fact in its ledger.

### Settling with the sarraf

The sarraf asks for the toman ready above the working amount (one working day).
The representative either sends toman with the receipt (a `handover-sent`
entry; the debt falls when the receiver, the sarraf or another of its
representatives, confirms), or pays with its own hawala at the sarraf's mid
rate: the indexer reads the IOU transfer from the representative to the sarraf
on chain (`toman-settle-routes.ts`), records it once per transaction, and the
`buy-with-hawala` entry counts on the representative's signature alone.

## A part's states

| State | What can happen | Who | Deadline / if it passes (`settle`, anyone) |
|---|---|---|---|
| Waiting | marked sent (`markSent`, receipt + tracking-code hashes) | payer | until the deal's finish time; then back to the owner |
| Sent | confirmed; disputed | confirmer; either side, or the sarraf whose hawala a customer buys | 3 days without pauses: with a receipt and its number, Confirmed by silence; cash or one of them missing, disputed by itself |
| Confirmed by silence | disputed, while the deal's other parts keep it here | the same as in Sent | paid like any other Confirmed part |
| Disputed | judges drawn (`drawJudges`, anyone); evidence, refuse one judge each; judge divides; split both sides signed | either side; judge | 24 h evidence, then 3 days per judge, at most 2 |
| Undecided | split both sides signed (EIP-712 `Split`); evidence in the first 24 h | anyone submits | none: stays until both sign or one gives way |
| Confirmed by its receiver | paid with the deal's other confirmed parts (`payOut`, anyone, if the last one was disputed) | | once no part is Waiting or Sent |
| Closed | hawala that could not be received waits in `owed` | | |

Give way, always open before the part is confirmed or closed: the payer returns
the hawala to the owner (`returnToOwner`), the confirmer confirms. What the
confirmer said itself is final. No one takes hawala back while a part is Sent. A
disputed part does not hold back the others. A judge's decision and a signed
split pay at once. All amounts are whole: a decision names the hawala to the
payee, the rest goes to the owner, so nothing is left behind.

## Silence

The receiving side has `CONFIRM_WINDOW`, 3 days, to answer once a part is
marked sent. If it says nothing, `settle` counts the toman as received: the
part is Confirmed (event `ReceivedBySilence`) and paid like any other.

- **Only with both hashes.** `markSent` must carry the receipt's and the
  tracking code's hash. With one missing, and always for a cash deal
  (`Deal.cash`, set by `openFromFloat`), silence opens a dispute instead
  (reason 0): cash has no bank receipt to show. `Part.silenceReleases` says
  which of the two it will be.
- **The clock starts once.** A part is marked sent one time; no later step or
  evidence moves the clock. A payer who marks late only ends later.
- **A pause stops the clock.** `dueAt` adds every paused second since the part
  was marked (`ProtocolGuard.pausedSeconds`, over any number of pauses), and
  nothing is due during one. While a pause runs, `dueAt` assumes its full
  length; ending it early brings the time earlier by as much.
- **"Not received" stops it until the hawala is paid out.** That is later than
  `dueAt` when nobody has called `settle` yet, and later than `settle` in a deal
  of several parts: a part silence counted waits here until no other part is
  Waiting or Sent, and `dispute` still takes it back. `Part.silenceReleases`
  stays set as long as nobody confirmed. Whichever is included first wins; a
  part that is paid out cannot be disputed.
- **Who may say it:** either side, and in a purchase also the owner of the
  hawala. There a representative answers for hawala that is the sarraf's, so
  the sarraf may call `dispute` itself (with one evidence hash if it likes).
  Adding evidence later, refusing a judge and signing a split stay with the two
  sides.
- **Answering needs no gas and no sarraf.** `dispute` is sponsored through the
  `StepRouter` (below). If that is used up or down, the receiver signs
  `NotReceived(dealId, partId, reason)` (EIP-712) and anyone sends it with
  `disputeBySignature`; the indexer does so from the keeper's key
  (`POST /toman/disputes/:deal/:part/not-received`), with at most 250,000 gas
  each and 12 a day per account. All accounts together get 100 a day for deals
  the server recorded, and 24 a day for other deals, where the part must be at
  least 1 USDT. The server never spends the last 3,000,000 gas' worth of the
  keeper's balance on them: that is kept for the keeper's own steps.
- **Anyone may call `settle`** and pays its gas; the keeper does it normally.
  If it has not, the payer's app offers "Release the hawala now" once the time
  has passed.

The contract sees two hashes, not a receipt: it cannot tell a real one from a
false one, and neither can the app. A receiver who does not look for three days
loses to a forged receipt. What stands against that
(`services/indexer/src/toman-answers.ts`):

- Before a seller's hawala goes into the escrow the app says that it will have
  3 days to answer, that no answer counts as received, and that cash is never
  released this way.
- Reminders at once, then 48, 24, 6 and 1 hour before, each with the exact
  time. In a purchase the sarraf gets those from 48 hours on. One more goes to
  both when silence has counted a part that is still here.
- The same time on every screen of the deal, the sarraf's desk included, and
  one tap on "Not received".
- The first screen, also right after the app starts, when nobody is signed in:
  `GET /toman/waiting/:account` gives only how many parts wait for an account
  and the first time. Both follow from the escrow's public state (the account
  is the part's confirmer); which deal it is, the amount and the other side
  need the sign-in.

The books keep the difference. A part its receiver confirmed is booked at once;
one that silence counted is booked when it is paid out, and that entry says that
nobody confirmed the toman.

The app also says how fast a side usually answers: the median of its last 20
answers, at least 5, in five plain steps. "Received" and "not received" count
the same, silence counts as the full three days. Only the payer of an open deal
sees a representative's or sarraf's; a customer sees its own, and nobody else
does.

## Judges

A certified sarraf opts in with `setJudging(true)` (at most 24, which keeps a
draw under 250k gas). Opening a dispute commits to the next block; once it
exists anyone calls `drawJudges`, and that block's hash, with the deal and
part, picks two judges uniformly from the pool members that are certified, not
suspended, and not the deal's sarraf, the customer's sarraf when the deal
opened or now, a sarraf that ever removed the customer, the customer or the
part's representative. `MemberRegistry` keeps those removals (`boundTo`, never
cleared), so a sarraf cannot remove the customer just before the deal, or pass it
through another sarraf, to become a possible judge. A sarraf the customer left by
itself can be drawn: otherwise a customer could join and leave the honest ones
until only the judge it wants is left. Who may judge is asked at the draw only, so
joining a drawn judge does not take the case from it. Neither side knows the hash when it
opens the dispute and the caller cannot pick it; a Celo sequencer still has
some influence. The hash gives every sarraf in the pool a rank of its own
(from the hash and its address) and the two highest judge, so the order of the
pool means nothing. A sarraf takes part only in draws committed after it
joined: each pool entry keeps the block it joined in. So once the hash can be
read, leaving, being pruned or coming back only loses a sarraf its own turn, to
the next in rank; it cannot give the turn to somebody it chose. Leaving and
pruning work at once, also while a draw waits. If nobody draws while the hash is readable it is gone and a new
block is committed: a reroll. The escrow reads a hash for 256 blocks through
the opcode and, where the chain keeps EIP-2935's history (Celo does), for
8191 blocks (about 2 h 15 min on Celo). A party who dislikes the judges the
committed hash gives can still refuse to draw and wait for a reroll, as often
as it likes, for as long as the other side never draws; so the other side's
app (or a keeper) must draw as soon as the block exists. Each side may refuse one judge in the 24 h evidence window: the other
judge takes the first turn and a new second one is drawn from a new committed
block. While a draw is waiting nobody may refuse ("draw first"): a side could
otherwise read the coming judge in the hash and throw it away unseen. So the
second side to refuse waits a few seconds, until the draw is made. With one eligible sarraf there is one judge; with none the part is
Undecided once drawn. A judge who has since lost certification, been
suspended or had the customer as a member cannot decide; the next judge's turn
comes when its 3 days start. Judges are not paid.

The maintainer has no power over a deal. The protocol pause only delays
payouts (they are booked in `owed`) and stops the silence clock. The app's first
screen shows what `owed` holds for the account and takes it with `claim`, all of
it or as much as the account's limit allows.

### Disputes in the app

`/toman-dispute` (both sides) and `/desk/judge` (a sarraf's desk: opting in to
judging, the cases it was drawn for, and disputes in its own deals) read one
part through `GET /toman/disputes/:deal/:part`, which re-reads the escrow on
every call; only the two sides, the judges drawn now and the deal's sarraf
see it (a refused judge loses access). Members and shops get no address or
transaction hash, except the encoded `refuseJudge` calls their app sends.

- Before the first step both sides read what happens if nobody decides: the
  case goes to the legal authorities, and the hawala stays until both sign
  the same split or one side gives way.
- Evidence is one image (3 MB, its declared size capped) or one note per
  `addEvidence` step, 10 per side. The file is stored sealed with
  `TOMAN_DATA_KEY`; the chain gets its fingerprint (an image's keccak256, a
  note's keccak of `dovizir-note|deal|part|text`). The other side sees it only
  once the escrow recorded it for this part.
- The judge whose turn it is writes a reason; `decide` carries
  keccak(`dovizir-reason|deal|part|toPayee|text`), so the text is bound to the
  division.
- A split: one side signs `Split(dealId, partId, toPayee)` (EIP-712, domain
  "Dovizir TomanEscrow" v1) and the server checks and keeps it; the other
  accepts with `splitBySignatures`, passing `0x` for its own signature.
  "How much toman arrived" becomes `toPayee` proportionally, rounded down.
- The evidence file (`GET …/pdf`, both sides, the judges and the deal's
  sarraf; a few per person per 10 minutes) is built on demand, so it is
  current after every step: a Persian PDF (Vazirmatn, SIL OFL 1.1; Solar
  Hijri dates) with the timeline, the parties by checked name, the amounts,
  and every image with its fingerprint checked against the escrow. A receipt
  is "ok" only as this part's Sent ref or Evidence, a tracking code only
  inside the transaction that marked this part sent. `records.json` and the
  original images are attached to the PDF for anyone to re-check. The only
  address in it is the escrow's.
- A divided flow-1 sale books the sarraf's toman in proportion to what it got.

## The parties can always act

`markSent` (and `markSentMany`, if every part in it is the caller's and due),
`dispute`, `addEvidence`, `refuseJudge`, `drawJudges` and (for the customer)
`payOut`, by a party when due, are sponsored even if the party's
sarraf removed it, emptied its tank or used its quota: the paymaster's one
escrow slot holds the `StepRouter`, which asks the escrow being called. The
owner of the hawala gets the same for `dispute`. The deal's sarraf pays, else
the maintainer. The router allows 2 tries per account, part and step, and 10
sponsored steps a day per account and paying sarraf (`markSentMany` is one step,
and one `markSent` try of each of its parts), so neither side can use up
the other's tries. While the paying sarraf's tank holds less than the largest op
can cost (`maxCostPerOp`), the maintainer may pay, so those steps also share 20
a day per paying sarraf (as the paymaster's security calls and the shop escrow's
buyer steps do): parties cannot drain the maintainer's balance through one
sarraf's deals. A sarraf that keeps its tank filled is never under that shared
limit.

A party that is not, and never was, the paying sarraf's member is a visitor:
usually the customer of another sarraf. Any address can open a sale that names a
sarraf, without asking it, so visitors have tighter limits, apart from the
members':

- Only a visitor whose own sarraf (or last one) was certified at some time. An
  account that was never anybody's member, or only a never-certified sarraf's,
  is not sponsored here. The app makes no toman deal for such an account.
- 5 steps a day per account at one paying sarraf (instead of 10; no count per
  part), and 20 a day for all visitors from the same sarraf together. So nobody
  can use up the steps of another sarraf's customers.
- From the tank only while it can pay 10 of the largest ops (30 CELO on Celo),
  not counting what it holds back for account security. Below that the
  maintainer pays, at most 10 visitors' steps a day per paying sarraf. The rest
  of the tank is for the sarraf's own members.

These limits matter only when the visitor's own sarraf does not pay: the
paymaster asks the router only if the visitor's own sarraf has an empty tank or
a quota is used up. Accounts of a sarraf's own members, and those it once had,
keep the limits above.

Against silence that limit is not the last word: a signed "not received"
goes out through the keeper without the paymaster (see "Silence"). `settle` and
`claim` are not sponsored this way: they are ordinary steps, paid by the
account's own sarraf or by the account. Shop-escrow steps pass through unchanged
and keep their own budget.

## Privacy

Stored: amounts, times, parties and evidence hashes. Never names, card numbers
or toman balances. An evidence hash is accepted once in the whole contract, so
a receipt or tracking code cannot be used twice. On the server
(`toman-evidence-use.ts`) the one who paid is barred only by a use the chain saw
or by its own other records. What somebody else only wrote down never stops it:
the other side's bank shows the same number, so it could be typed first. Both
sides of one purchase may give the same slip. The app must hash a tracking
code with one fixed, secret key (not per deal), or the short code could be
guessed from its hash while reuse stays detectable. The indexer derives that
key from `TOMAN_DATA_KEY` (HMAC-SHA256 of the normalised code: any digit
script, spaces and dashes dropped), and the receipt image's hash is its
keccak256.

## Hawala sent, but never reported

The app sends the hawala to the escrow and then tells the server the
transaction's hash. That second step can be lost (the app was closed, no
connection). So:

- The app keeps the hash until the server took it (`use-reported-tx.ts`). While
  it is kept, the button only reports and never sends again.
- The server also looks at every deal the escrow opens (`toman-scan.ts`). It
  waits a minute for the app's own report. Then a deal it does not know is linked
  if exactly one QR sale or large order of the same owner fits it: the same
  people, amount, parts and length of the lock, and funded while that request
  could be. While two fit, it waits for the report. Once the deal's time to be
  paid has passed it is recorded only to be given back. Each deal is read once,
  with a few reads a pass and per owner.
- A representative's hold that was not reported is linked to the one request of
  that customer it fits, or else recorded on its own. Once a receipt was given or
  the toman booked there, a late report no longer moves it to the request.
- A request that ran out of time is shown as "still checking" until that search
  has passed its time. Only then does the app say that nothing was locked.
- A representative's hawala to its sarraf counts when it was sent within the
  quote's 15 minutes, however late it is reported.

## Keeper

The keeper (`services/indexer/src/toman-escrow-chain.ts`, run by the
indexer every 5 s) calls `drawJudges` one block after a dispute or a
refusal commits (so a reroll needs both sides to stay silent AND the keeper
to be down), `settle` once `dueAt` has passed, and `payOut` for confirmed
parts held back by a dispute. It follows every part from the escrow's own
events, also one added by a split, and looks first at the part that has waited
longest. Anybody can open worthless deals in the escrow,
so a deal this server did not record gets little: a part that was never marked
sent is dropped once its time has passed (its owner settles it), a part below
1 USDT is dropped at once, and all such deals together get 20 transactions a
day. The parties can take the same steps themselves, and linking the deal brings
it back. One pass pays for at most 10 transactions, also counting those that
were mined and failed; a part whose transaction failed waits 1 minute, then 2,
then 4, up to a day. It also sends signed "not received" answers
(`disputeBySignature`) for receivers whose own step could not be paid. It sends from its own key,
`TOMAN_KEEPER_KEY` in the indexer's secrets: an EOA holding a little gas
coin, never a party's key and never the paymaster. Unset or malformed: the
keeper is off (logged at start), and the parties' apps are the only ones
who draw or settle, and a signed "not received" has no sender. Fund it and watch its balance like the bundler's
wallets.

## Deploying it

An existing deployment cannot be given a new escrow, guard or router. The
token takes its guard once (`IouToken.initGuard`) and its exempt list once
(`initHoldingGate`), the pool its escrow once (`ReservePool.initHandOutEscrow`),
the paymaster its router once (`DovizirPaymaster.initShopEscrow`). A change to
`TomanEscrow`, `ProtocolGuard` or `StepRouter` therefore needs a complete new v1
deployment, and the indexer starts with an empty database.

## Not there yet

- Signatures from not-yet-deployed smart accounts (ERC-6492) are not accepted.
- Bundler validation rules: the router reads escrow state, `block.timestamp`
  and `block.number` during validation, exactly as the shop escrow already
  does. `ops/prod/dress-rehearsal.sh` step 8c sends markSent, dispute,
  drawJudges and payOut through production's guard and Alto (ordinary and
  router paths) on a Celo fork. A step sent in the last seconds before its
  deadline can still pass Alto's checks and fail at inclusion, reverting
  that bundle (as for the shop escrow's steps).
