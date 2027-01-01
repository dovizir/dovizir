# Evidence collector

When a sarraf asks to be certified, a person checks that the business is real and at least a year old. This
program does the looking up: it reads the sarraf's public pages and adds what it found to the open decision. It
never approves, rejects, signs or closes anything.

```bash
INDEXER_URL=http://127.0.0.1:<indexer port> \
COLLECTOR_TOKEN_FILE=/etc/dovizir/collector-token \
BUSINESS_DETAILS=/etc/dovizir/businesses.json \
node ops/maintainer/collect.mjs            # --dry-run prints and posts nothing; --force ignores the 3-day rule
BUSINESS_DETAILS=… node ops/maintainer/collect.mjs --subject 0x…   # only print: no server, no token
nice node --test --test-concurrency=1 ops/maintainer/*.test.mjs
```

Node 20 or newer, no packages to install.

## What it needs
- **Server routes.** `GET /maintainer/decisions?state=open` and `POST /maintainer/decisions/:id/evidence`, both with
  `Authorization: Bearer <collector token>`. Types: `packages/sdk/src/maintainer.ts`.
- **The token**, in a file that others cannot read (`chmod 600`). It is never a command-line option, never printed,
  and sent only to `INDEXER_URL`, which must be https or this machine.
- **The business details.** The app does not ask a sarraf for them yet, so they are written by hand into one JSON file
  (keep it private as well). Every field is optional; what is missing is reported as unknown.
  ```json
  { "0x<sarraf account>": { "website": "https://…", "telegram": "@…", "instagram": "@…", "phone": "+98…", "address": "…" } }
  ```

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
| `account-shown` | the sarraf's Dovizir account is written on a page | |

**`account-shown` matters most.** Anyone can name a well-known exchanger's website, phone and address. Ask the sarraf
to put the account's address in the channel or on the site for a day, then run with `--force`.

The recommendation is `approve` only when there is no `problem` and a year of prices, the phone, the address and
`account-shown` are all `ok`. Otherwise it is `look`. It is never `reject`.

Not proven by any of this: that the shop exists at the address, that the phone is answered, that the site had the same
owner a year ago. `.ir` domains have no RDAP; look them up at whois.nic.ir.

## Reading strangers' pages
`safe-fetch.mjs`: https on port 443 only; the name is resolved once, every address must be public, and the connection
goes to that address; each redirect (4 at most) is checked again; 25 seconds and 2 MB after unpacking; text only;
nothing is run; no cookies; a general user agent; 2 seconds between two requests to one site. Telegram, Instagram, the
web archive and the domain registry see which business is looked up, and this server's address, but not why.
What was found is a stranger's text: plain, at most 500 characters, never to be shown as HTML.

## On a timer
Not installed by anything here. Once an hour is enough: a decision is looked at again only after 3 days. For example:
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
