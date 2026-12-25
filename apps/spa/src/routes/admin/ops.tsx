"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { getChain, getChainId } from "@dovizir/sdk";
import { Msg, btnCls } from "@/components/v1d-ui";
import { fmt6, short } from "@/lib/v1d/use-v1d";
import { hasCap } from "@/lib/v1d/desk-math";
import { useRampSession } from "@/lib/ramp-auth";
import { rampSessionFor } from "@/lib/ramp-session";
import { OPS_THRESHOLDS } from "@/lib/ops/thresholds";
import { FEE_ACTIVATION_VOLUME } from "@/lib/v1d/issuance-fee";
import {
  coin,
  explorerBase,
  fetchOps,
  indexerLevel,
  OpsError,
  payoutLevel,
  payoutsLevel,
  paymasterLevel,
  protocolLevel,
  recoveriesLevel,
  recoveryLevel,
  splitDuration,
  utilisationLevel,
  walletLevel,
  walletsLevel,
  type Level,
  type OpsPayload,
} from "@/lib/ops/status";

const COIN = getChain().nativeCurrency.symbol;
const ZERO = "0x0000000000000000000000000000000000000000";
/** Bidi isolates for values interpolated into translated sentences: LTR for
 *  amount + unit (so RTL never reorders "20 CELO"), first-strong for dates. */
const ltrIso = (s: string) => `\u2066${s}\u2069`;
const autoIso = (s: string) => `\u2068${s}\u2069`;

const TONE: Record<Level, { dot: string; chip: string; border: string }> = {
  ok: { dot: "bg-success", chip: "bg-success/10 text-success", border: "border-s-success" },
  warn: { dot: "bg-warning", chip: "bg-warning/15 text-foreground", border: "border-s-warning" },
  critical: { dot: "bg-danger", chip: "bg-danger/10 text-danger", border: "border-s-danger" },
  unknown: { dot: "bg-muted", chip: "bg-surface-alt text-muted", border: "border-s-border" },
};

function Chip({ level, children }: { level: Level; children?: ReactNode }) {
  const t = useTranslations("v1ops");
  return (
    <span className={`inline-flex shrink-0 items-center gap-xs rounded-pill px-sm py-[2px] text-xs font-medium ${TONE[level].chip}`}>
      <span className={`h-2 w-2 rounded-full ${TONE[level].dot}`} aria-hidden />
      {children ?? t(`level.${level}`)}
    </span>
  );
}

function OpsCard({ title, level, hint, children, testId }: { title: string; level: Level; hint?: string; children: ReactNode; testId: string }) {
  return (
    <section data-testid={testId} data-level={level}
      className={`min-w-0 rounded-lg border-s-4 bg-surface p-lg shadow-card ${TONE[level].border}`}>
      <div className="mb-xs flex flex-wrap items-center justify-between gap-sm">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <Chip level={level} />
      </div>
      {hint ? <p className="mb-md text-xs text-muted">{hint}</p> : null}
      {children}
    </section>
  );
}

/** Label/value line; values are LTR islands (addresses, numbers) inside RTL text. */
function Line({ label, children, level }: { label: string; children: ReactNode; level?: Level }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-md gap-y-[2px] py-xs text-sm">
      <span className="text-muted">{label}</span>
      <span className="flex min-w-0 items-center gap-xs font-medium text-foreground">
        {level ? <span className={`h-2 w-2 shrink-0 rounded-full ${TONE[level].dot}`} aria-hidden /> : null}
        {children}
      </span>
    </div>
  );
}

const Ltr = ({ children, mono }: { children: ReactNode; mono?: boolean }) => (
  <span dir="ltr" className={mono ? "font-mono" : undefined}>{children}</span>
);

function useFmt() {
  const t = useTranslations("v1ops");
  const locale = useLocale();
  const ex = explorerBase(getChainId());
  return {
    usdt: (v: string) => <Ltr>{fmt6(BigInt(v))} USDT</Ltr>,
    coin: (wei: string | null, digits = 2) =>
      wei === null ? "—" : <Ltr>{coin(wei)!.toLocaleString("en-US", { maximumFractionDigits: digits })} {COIN}</Ltr>,
    dur: (s: number) => {
      const { d, h, m } = splitDuration(s);
      return d > 0 ? t("durDh", { d, h }) : t("durHm", { h, m });
    },
    when: (ts: number) =>
      new Date(ts * 1000).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC",
    addr: (a: string, kind: "address" | "tx" = "address") => {
      const label = <Ltr mono>{short(a)}</Ltr>;
      if (!ex || !a || a === ZERO) return label;
      return (
        <a href={`${ex}/${kind}/${a}`} target="_blank" rel="noreferrer noopener" className="text-primary underline" title={t("explorer")}>
          {label}
        </a>
      );
    },
  };
}

// ------------------------------------------------------------------ sections

function Recoveries({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const f = useFmt();
  const rows = [...d.recoveries].sort((a, b) => a.secondsLeft - b.secondsLeft || a.executesAt - b.executesAt);
  const name = (r: (typeof rows)[number]) => r.sarrafName ?? t("unnamed");
  const push = (p: boolean | null) => (p === null ? t("pushUnknown") : p ? t("pushOn") : t("pushOff"));
  return (
    <OpsCard testId="ops-recoveries" title={t("recTitle")} level={recoveriesLevel(rows)} hint={t("recHint")}>
      {!rows.length ? (
        <p className="text-sm text-muted">{t("recEmpty")}</p>
      ) : (
        <>
          {/* phones: one card per recovery */}
          <ul className="flex flex-col gap-sm md:hidden">
            {rows.map((r) => (
              <li key={r.account + r.txHash} className={`rounded-md border border-border border-s-4 p-sm ${TONE[recoveryLevel(r)].border}`}>
                <div className="flex flex-wrap items-center justify-between gap-sm">
                  <span className="min-w-0 text-sm font-semibold text-foreground">
                    {r.handle ? <Ltr>@{r.handle}</Ltr> : null} {f.addr(r.account)}
                  </span>
                  <Chip level={recoveryLevel(r)}>{t(`st.${r.status}`)}</Chip>
                </div>
                <Line label={t("colLeft")}>{r.status === "pending" ? f.dur(r.secondsLeft) : "—"}</Line>
                <Line label={t("colExecutes")}>{f.when(r.executesAt)}</Line>
                <Line label={t("colSarraf")}><span dir="auto">{name(r)}</span> {f.addr(r.sarraf)}</Line>
                <Line label={t("colStarted")}>{f.addr(r.txHash, "tx")} {f.when(r.startedAt)}</Line>
                <Line label={t("colPush")}>{push(r.push)}</Line>
              </li>
            ))}
          </ul>
          {/* wider screens: a table */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-xs" data-testid="ops-recoveries-table">
              <thead>
                <tr className="text-muted">
                  {["colAccount", "colSarraf", "colStarted", "colExecutes", "colLeft", "colStatus", "colPush"].map((k) => (
                    <th key={k} className="px-xs py-xs text-start font-medium">{t(k)}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => (
                  <tr key={r.account + r.txHash} className="align-top text-foreground">
                    <td className="px-xs py-xs">
                      {r.handle ? <div className="font-medium"><Ltr>@{r.handle}</Ltr></div> : null}
                      {f.addr(r.account)}
                    </td>
                    <td className="px-xs py-xs"><div><bdi>{name(r)}</bdi></div>{f.addr(r.sarraf)}</td>
                    <td className="px-xs py-xs">{f.when(r.startedAt)}<div>{f.addr(r.txHash, "tx")}</div></td>
                    <td className="px-xs py-xs">{f.when(r.executesAt)}</td>
                    <td className="whitespace-nowrap px-xs py-xs font-semibold">{r.status === "pending" ? f.dur(r.secondsLeft) : "—"}</td>
                    <td className="px-xs py-xs"><Chip level={recoveryLevel(r)}>{t(`st.${r.status}`)}</Chip></td>
                    <td className="px-xs py-xs">{push(r.push)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {!d.pushTracked && rows.length ? <p className="mt-sm text-xs text-muted">{t("pushNotTracked")}</p> : null}
    </OpsCard>
  );
}

function Paymaster({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const f = useFmt();
  const p = d.paymaster;
  const level = paymasterLevel(p);
  const top = p.perSarraf.slice(0, 5);
  return (
    <OpsCard testId="ops-paymaster" title={t("pmTitle")} level={level}>
      {p.error ? <Msg tone="danger">{t("readError")}</Msg> : null}
      <Line label={t("deposit")} level={level}>{f.coin(p.deposit)}</Line>
      <Line label={t("daysLeft")}>{p.daysLeft === null ? t("noBurn") : <Ltr>{p.daysLeft.toLocaleString("en-US", { maximumFractionDigits: 1 })}</Ltr>}</Line>
      <Line label={t("burn")}>{f.coin(p.burnPerDay, 3)} <span className="text-muted">{t("perDay")}</span></Line>
      <Line label={t("stake")}>
        {p.staked === null ? "—" : p.staked ? <>{f.coin(p.stake)} <span className="text-muted">({t("staked")})</span></> : <span className="text-danger">{t("notStaked")}</span>}
      </Line>
      <Line label={t("ops24")}><Ltr>{p.d1.ops}</Ltr>{p.d1.failed ? <span className="ms-xs text-danger">{t("failed", { n: p.d1.failed })}</span> : null}</Line>
      <Line label={t("gas24")}>{f.coin(p.d1.gas, 3)}</Line>
      <Line label={t("ops7")}><Ltr>{p.d7.ops}</Ltr>{p.d7.failed ? <span className="ms-xs text-danger">{t("failed", { n: p.d7.failed })}</span> : null}</Line>
      <Line label={t("gas7")}>{f.coin(p.d7.gas, 3)}</Line>
      {top.length ? (
        <>
          <h3 className="mt-md text-sm font-medium text-foreground">{t("topSarrafs")}</h3>
          <table className="mt-xs w-full text-xs" data-testid="ops-top-gas">
            <thead>
              <tr className="text-muted">
                <th className="py-xs text-start font-medium">{t("colSarraf")}</th>
                <th className="py-xs text-end font-medium">{t("colOps")}</th>
                <th className="py-xs text-end font-medium">{t("colGas")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {top.map((s) => (
                <tr key={s.sarraf} className="text-foreground">
                  <td className="py-xs">
                    {s.sarraf === ZERO ? t("vetoPath") : <><span dir="auto">{s.name ?? t("unnamed")}</span> {f.addr(s.sarraf)}</>}
                  </td>
                  <td className="py-xs text-end"><Ltr>{s.d7.ops}</Ltr></td>
                  <td className="py-xs text-end">{f.coin(s.d7.gas, 3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </OpsCard>
  );
}

function Wallets({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const f = useFmt();
  return (
    <OpsCard testId="ops-wallets" title={t("walTitle")} level={walletsLevel(d.wallets)}>
      {d.wallets.map((w) => {
        const configured = w.address && w.address !== ZERO;
        const lim = OPS_THRESHOLDS.wallets[w.role];
        return (
          <div key={w.role} className="py-xs">
            <Line label={t(w.role)} level={walletLevel(w)}>
              {configured ? (w.balance === null ? t("readError") : f.coin(w.balance)) : <span className="text-muted">{t("notConfigured")}</span>}
            </Line>
            {configured ? (
              <p className="flex flex-wrap justify-between gap-x-md text-xs text-muted">
                {f.addr(w.address)}
                <span>{t("lowAt", { amount: ltrIso(`${lim.critical} ${COIN}`) })}</span>
              </p>
            ) : null}
          </div>
        );
      })}
    </OpsCard>
  );
}

function Treasury({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const f = useFmt();
  const tr = d.treasury;
  return (
    <OpsCard testId="ops-treasury" title={t("payTitle")} level={payoutsLevel(tr.pending)} hint={t("payHint")}>
      {!tr.pending.length ? (
        <p className="text-sm text-muted">{t("payEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-sm">
          {tr.pending.map((p) => (
            <li key={p.id} className={`rounded-md border border-border border-s-4 p-sm ${TONE[payoutLevel(p)].border}`}>
              <div className="flex flex-wrap items-center justify-between gap-sm">
                <span className="text-sm font-semibold text-foreground"><Ltr>#{p.id}</Ltr> · {f.usdt(p.amount)}</span>
                <Chip level={payoutLevel(p)}>{p.secondsLeft > 0 ? f.dur(p.secondsLeft) : t("payReady")}</Chip>
              </div>
              <Line label={t("colTo")}>{f.addr(p.to)}</Line>
              <Line label={t("colReady")}>{f.when(p.readyAt)}</Line>
              {p.reason ? <Line label={t("colReason")}><span dir="auto">{p.reason}</span></Line> : null}
            </li>
          ))}
        </ul>
      )}
      <h3 className="mt-md text-sm font-medium text-foreground">{t("fund")}</h3>
      {tr.fund ? (
        <>
          <Line label={t("fundTotal")}>{f.usdt(tr.fund.total)}</Line>
          <Line label={t("fundOverseeing")}>{f.usdt(tr.fund.overseeing)}</Line>
          <Line label={t("fundMaintenance")}>{f.usdt(tr.fund.maintenance)}</Line>
          {tr.pending.length ? <Line label={t("pendingTotal")}>{f.usdt(tr.pendingTotal)}</Line> : null}
        </>
      ) : (
        <p className="text-xs text-muted">{t("readError")}</p>
      )}
    </OpsCard>
  );
}

function Protocol({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const td = useTranslations("v1d");
  const f = useFmt();
  const p = d.protocol;
  const near = new Set(p.nearFloor);
  return (
    <OpsCard testId="ops-protocol" title={t("protoTitle")} level={protocolLevel(p)}>
      <Line label={t("pauseState")} level={p.pause.paused ? "critical" : "ok"}>
        {p.pause.paused ? t("pausedUntil", { time: autoIso(f.when(p.pause.pausedUntil)) }) : t("running")}
      </Line>
      {!p.pause.paused ? (
        <Line label={t("pauseNext")}>{p.pause.canPause ? t("canPause") : f.when(p.pause.cooldownEndsAt)}</Line>
      ) : null}
      <Line label={t("tvl")}>{f.usdt(p.tvl)}</Line>
      <Line label={t("outstanding")}>{f.usdt(p.outstanding)}</Line>
      <Line label={t("certified")}><Ltr>{p.certifiedCount}</Ltr></Line>
      <Line label={t("floor")}>{f.usdt(p.floor)}</Line>
      <Line label={t("nearFloor")} level={near.size ? "warn" : "ok"}>
        {near.size ? <Ltr>{near.size}</Ltr> : t("nearFloorNone")}
      </Line>
      {p.sarrafs.length ? (
        <div className="mt-sm overflow-x-auto">
          <table className="w-full text-xs" data-testid="ops-sarrafs">
            <thead>
              <tr className="text-muted">
                <th className="py-xs text-start font-medium">{t("colSarraf")}</th>
                <th className="px-xs py-xs text-end font-medium">{t("outstanding")}</th>
                <th className="py-xs text-end font-medium">{t("colUse")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {p.sarrafs.map((s) => {
                const lv = utilisationLevel(s.utilisationBps);
                return (
                  <tr key={s.sarraf} className="align-top text-foreground">
                    <td className="py-xs">
                      <div className="flex flex-wrap items-center gap-xs">
                        <span dir="auto">{s.name ?? t("unnamed")}</span>
                        {near.has(s.sarraf) ? <Chip level="warn">{t(`band.${s.band}`)}</Chip> : null}
                        {!s.certified ? <span className="text-muted">({t("uncertified")})</span> : null}
                      </div>
                      {f.addr(s.sarraf)}
                    </td>
                    <td className="px-xs py-xs text-end">
                      <Ltr>{fmt6(BigInt(s.outstanding))}</Ltr>
                      {hasCap(BigInt(s.cap)) ? <div className="text-muted"><Ltr>/ {fmt6(BigInt(s.cap))}</Ltr></div> : null}
                    </td>
                    <td className="py-xs text-end">
                      {hasCap(BigInt(s.cap)) ? (
                        <>
                          <span className="inline-flex items-center gap-xs">
                            <span className={`h-2 w-2 rounded-full ${TONE[lv].dot}`} aria-hidden />
                            <Ltr>{(s.utilisationBps / 100).toFixed(1)}%</Ltr>
                          </span>
                          <div className="ms-auto mt-[2px] h-1 w-16 overflow-hidden rounded-pill bg-surface-alt">
                            <div className={`h-full ${TONE[lv].dot}`} style={{ width: `${Math.min(100, s.utilisationBps / 100)}%` }} />
                          </div>
                        </>
                      ) : (
                        <span className="text-muted">{td("noLimit")}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="mt-xs text-xs text-muted">{t("unitNote")}</p>
        </div>
      ) : null}
    </OpsCard>
  );
}

function IssuanceFees({ d }: { d: OpsPayload }) {
  const t = useTranslations("fee");
  const f = useFmt();
  const i = d.issuance;
  if (!i) return null;
  const s = i.state;
  return (
    <OpsCard testId="ops-issuance" title={t("opsTitle")} level={s ? "ok" : "unknown"}>
      <Line label={t("opsCollected")}>{f.usdt(i.collected)}</Line>
      {s ? (
        <>
          <Line label={t("opsTreasury")}>{f.usdt(s.treasuryBalance)}</Line>
          <Line label={t("adminRate")}><Ltr>{s.rateBps / 100}%</Ltr></Line>
          <Line label={t("progress")}><Ltr>{fmt6(BigInt(s.totalIssued))} / {fmt6(FEE_ACTIVATION_VOLUME)} USDT</Ltr></Line>
          <p className="py-xs text-xs text-muted">{s.activatedAt === 0 ? t("adminInactive") : t("adminActiveSince", { date: autoIso(f.when(s.activatedAt)) })}</p>
          {s.sarrafs.length ? (
            <ul className="mt-sm divide-y divide-border text-xs" data-testid="ops-issuance-sarrafs">
              {s.sarrafs.map((r) => (
                <li key={r.sarraf} className="flex flex-wrap items-center justify-between gap-sm py-xs text-foreground">
                  <span><bdi>{r.name ?? f.addr(r.sarraf)}</bdi></span>
                  <span className="text-muted">
                    {r.exempt ? t("opsExempt") : r.earlyAdopter ? (s.activatedAt === 0 ? t("opsQualified") : t("opsEnded")) : s.activatedAt === 0 ? t("opsNotYet") : t("opsPays")}
                    {" · "}
                    <Ltr>{fmt6(BigInt(r.issuedBeforeFee))} USDT</Ltr>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="mt-xs text-xs text-muted">{t("opsPayoutHint", { fn: ltrIso("FeeTreasury.proposeFees") })}</p>
        </>
      ) : (
        <p className="text-xs text-muted">{t("unreadable")}</p>
      )}
    </OpsCard>
  );
}

function Indexer({ d }: { d: OpsPayload }) {
  const t = useTranslations("v1ops");
  const i = d.indexer;
  const level = indexerLevel(i);
  return (
    <OpsCard testId="ops-indexer" title={t("idxTitle")} level={level}>
      <Line label={t("lag")} level={level}>{i.lag === null ? t("readError") : t("lagBlocks", { n: i.lag })}</Line>
      <Line label={t("lastBlock")}><Ltr>{i.lastSyncedBlock}</Ltr></Line>
      <Line label={t("head")}><Ltr>{i.head ?? "—"}</Ltr></Line>
    </OpsCard>
  );
}

// ------------------------------------------------------------------ tab

/**
 * The maintainer's Operations tab. Data: GET /admin/ops behind a read
 * session (one signature, 30 minutes); polls every 30 s.
 */
export function OpsDashboard() {
  const t = useTranslations("v1ops");
  const locale = useLocale();
  const { address } = useAccount();
  const session = useRampSession();
  const [, bump] = useState(0);
  const [signErr, setSignErr] = useState<string | null>(null);
  const signedIn = !!rampSessionFor(address);
  const q = useQuery({
    queryKey: ["v1ops", address],
    enabled: signedIn,
    refetchInterval: OPS_THRESHOLDS.pollMs,
    retry: (n, e) => !(e instanceof OpsError && (e.status === 401 || e.status === 403)) && n < 2,
    queryFn: ({ signal }) => fetchOps(signal),
  });
  const status = q.error instanceof OpsError ? q.error.status : 0;

  if (!signedIn || status === 401)
    return (
      <section className="flex flex-col gap-sm rounded-lg bg-surface p-lg shadow-card" data-testid="ops-signin">
        <h2 className="text-base font-semibold text-foreground">{t("signIn")}</h2>
        <p className="text-xs text-muted">{t("signInHint")}</p>
        <button type="button" className={`${btnCls} self-start`}
          onClick={async () => {
            setSignErr(null);
            try { await session.ensure(); bump((n) => n + 1); await q.refetch(); } catch (e) { setSignErr((e as Error).message.slice(0, 200)); }
          }}>
          {t("signInButton")}
        </button>
        {signErr ? <Msg tone="danger">{signErr}</Msg> : null}
      </section>
    );
  if (status === 403) return <Msg tone="danger">{t("forbidden")}</Msg>;
  if (q.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  if (!q.data) return <Msg tone="danger">{t("loadError")}</Msg>;
  const d = q.data;
  return (
    <div className="flex flex-col gap-lg" data-testid="ops-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <p className="text-xs text-muted">{t("hint")}</p>
        <p className="text-xs text-muted">
          {t("updated", { time: autoIso(new Date(d.generatedAt * 1000).toLocaleTimeString(locale, { timeStyle: "short", timeZone: "UTC" }) + " UTC") })}
          {q.isError ? <span className="ms-xs text-danger">· {t("loadError")}</span> : null}
        </p>
      </div>
      <Recoveries d={d} />
      <div className="grid grid-cols-1 gap-lg md:grid-cols-2">
        <Paymaster d={d} />
        <div className="flex min-w-0 flex-col gap-lg">
          <Wallets d={d} />
          <Indexer d={d} />
        </div>
        <Treasury d={d} />
        <IssuanceFees d={d} />
        <Protocol d={d} />
      </div>
    </div>
  );
}
