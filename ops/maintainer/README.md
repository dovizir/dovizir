# Evidence collector

When a sarraf asks to be certified, a person checks that the business is real and at least a year old. This
program does the looking up: it reads the sarraf's public pages and adds what it found to the open decision. It
never approves, rejects, signs or closes anything.

```bash
INDEXER_URL=http://127.0.0.1:<indexer port> \
COLLECTOR_TOKEN_FILE=/etc/dovizir/collector-token \
node ops/maintainer/collect.mjs            # --dry-run prints and posts nothing; --force ignores the 3-day rule
                                           # --subject 0x… only looks up one sarraf and prints
nice node --test --test-concurrency=1 ops/maintainer/*.test.mjs
```

Node 20 or newer, no packages to install.

## What it needs
- **Server routes**, all with `Authorization: Bearer <collector token>`: `GET /maintainer/decisions?state=open`,
  `POST /maintainer/decisions/:id/evidence` (types: `packages/sdk/src/maintainer.ts`) and
  `GET /business-details/:sarraf` (`packages/sdk/src/business.ts`).
- **The token**, 32 characters or more, for example from `openssl rand -hex 32`, in a file that others cannot read
  (`chmod 600`). The indexer gets the same one as `MAINTAINER_COLLECTOR_TOKEN`. It is never a command-line option, never
  printed, and sent only to `INDEXER_URL`, which must be https or this machine.
- **The business details.** The sarraf gives them in the app, and this program reads them from the server, which shows
  them only while a check of that sarraf is open. For tests, a sarraf that gave nothing can be described in a JSON file
  named in `BUSINESS_DETAILS`; with `--subject` such a sarraf needs no server and no token. Every field is optional there.
  ```json
  { "0x<sarraf account>": { "website": "https://…", "telegram": "@…", "instagram": "@…", "phone": "+98…", "address": "…" } }
  ```

Details that were changed come as a new decision, so what was found for earlier ones is never shown with them. What was
found stays with the decision after the sarraf has deleted the details. It quotes the public pages, with a phone number
or address that they show; one that was given and is not on them is not repeated.

## What it reports
`ok`: the page itself shows it. `problem`: the page itself shows the opposite. `unknown`: anything else, which is
normal: many Iranian sites refuse visitors from abroad, and that is not the sarraf's fault.

| `check` | `ok` means | `problem` means |
|---|---|---|
| `details-given` | (never) | (never; `unknown` = nothing usable was given) |
| `website-live` | the page opens today and has text | the name or the page does not exist, or the name points inside a private network |
| `website-prices` | exchange rates in its text today | |
| `website-history` | the web archive has a copy at least a year old | |
| `price-history` | rates in 3 or more archived copies, one at least a year old | |
| `domain-age` | registered at least a year ago (RDAP) | registered less than a year ago |
| `telegram-history` | a post at least a year old and one from the last 30 days | silent for 30 days, or its very first posts are younger than a year |
| `telegram-prices` | rates in both; edited posts do not count | |
| `instagram-public` | the profile exists; says nothing about age | |
| `phone` | the number given is on a page read | the pages offer other numbers, not this one |
| `address` | all telling words of the address stand together on a page | |
| `account-shown` | the sarraf's short Dovizir name (`s-…`) or its account address is written on a page | |

**`account-shown` matters most.** Anyone can name a well-known exchanger's website, phone and address. So the app asks
the sarraf to write its short name there until the check is over. It speaks only for the site or channel it is written
on: the text says which one, and what else was found on that same one. **A person has to open the page and see that the
owner wrote it**: on a website it can be a visitor's comment. An Instagram profile often cannot be read without a
sign-in: look for the name there by hand. If two accounts ever had the same short name, the server asks for the whole
address instead.

A page whose own address holds what is looked for, or cannot be decoded, proves nothing by showing it.

The recommendation is `approve` only when there is no `problem` and the Telegram channel alone shows all of it:
`account-shown`, a year of posts with prices, the phone and the address. Its public page holds only what the channel
posted. Otherwise it is `look`, also when a website shows everything. It is never `reject`.

Not proven by any of this: that the shop exists at the address, that the phone is answered, that the site had the same
owner a year ago. `.ir` domains have no RDAP; look them up at whois.nic.ir.

## Reading strangers' pages
`safe-fetch.mjs`: https on port 443 only; the name is resolved once, every address must be public, and the connection
goes to that address; each redirect (4 at most) is checked again; 25 seconds and 2 MB after unpacking; text only;
nothing is run; no cookies; a general user agent; 2 seconds between two requests to one site. Telegram, Instagram, the
web archive and the domain registry see which business is looked up, and this server's address, but not why.
What was found is a stranger's text: plain, at most 500 characters, never to be shown as HTML.

## On a timer
Not installed by anything here. Once an hour is enough: a decision is looked at again after 3 days. One sarraf takes 4
minutes at most (`MAX_SECONDS`), and what was not read by then is `unknown`. Yearly rechecks come first, then whoever has
most USDT in the pool, so a run that is stopped has done those. For example:
```ini
# dovizir-collector.service
[Service]
Type=oneshot
User=dovizir
EnvironmentFile=/etc/dovizir/collector.env
ExecStart=/usr/bin/node /path/to/dovizir/ops/maintainer/collect.mjs
Nice=10
TimeoutStartSec=30min
# dovizir-collector.timer
[Timer]
OnCalendar=hourly
RandomizedDelaySec=10min
[Install]
WantedBy=timers.target
```
It ends with an error code if a decision could not be worked on; the next run tries again. With cron, put `flock -n`
in front so that two runs never overlap.

## Where a written summary could be added later
`gather({ …, summarise })` in `checks.mjs` takes an async function: evidence list in, short text out. Nothing passes
one today, and no key or paid service is needed. Its text is added as the check `summary`, always `unknown`, after the
recommendation is made, so it cannot change it. If a language model is ever used there: the evidence holds strangers'
text, so give the model no tools and no secrets, and treat its answer as one more stranger's text.

## Warning rules
The rules for `suspicious` decisions are in `services/indexer/src/maintainer-rules.ts` (called by the indexer), with
every threshold and its reason in one table, `SUSPICIOUS`.
