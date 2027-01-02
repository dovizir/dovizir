"use client";

/**
 * Client for the indexer's /directory: who people are, without addresses on
 * screen. Members and shops name each other by @handle, phone, email or a
 * short-lived "~token". The server does not say which account that is, except
 * where the asker knows it anyway (a sarraf, or a sarraf's own customer);
 * everybody else is paid through a seal (lib/sealed). Never rendered.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useSignTypedData } from "wagmi";
import {
  buildHandleActionTypedData,
  getChainId,
  getProtocolGuard,
  PAY_TOKEN_RE,
  SARRAF_SLUG_RE,
  isValidHandle,
  sarrafSlug,
  type HandleActionName,
} from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionFor, rampSessionHeaders } from "@/lib/ramp-session";

export interface Recipient {
  /** Names the recipient to this payer only (lib/v1h/recipient.ts). */
  ref: string;
  /** What the recipient's Receive screen shows; null for a sarraf, whose code each phone works out. */
  code: string | null;
  /** Only for a sarraf, or a sarraf's own customer. */
  account?: `0x${string}`;
  handle: string | null;
  sarraf: { slug: string; name: string | null } | null;
}

export type DirectoryProblem = "changed" | "dayLimit" | "notFound" | "limited" | "forbidden" | "taken" | "unavailable";

export class DirectoryError extends Error {
  constructor(
    public readonly problem: DirectoryProblem,
    /** The server's own word for it, when it sent one. */
    public readonly detail?: string,
  ) {
    super(detail ? `${problem}: ${detail}` : problem);
  }
}

const PROBLEM: Record<number, DirectoryProblem> = { 403: "forbidden", 404: "notFound", 409: "taken", 429: "limited" };

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${INDEXER_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...rampSessionHeaders() },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new DirectoryError("unavailable");
  }
  if (res.status === 401) clearRampSession();
  if (!res.ok) {
    const detail = await res.json().then((j: { error?: unknown }) => (typeof j.error === "string" ? j.error : undefined), () => undefined);
    throw new DirectoryError(PROBLEM[res.status] ?? "unavailable", detail);
  }
  return (await res.json()) as T;
}

export type PayQuery =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "handle" | "token" | "contact" | "slug"; q: string };

/** What somebody typed or scanned as a recipient. An address is not one. */
export function classifyRecipient(raw: string): PayQuery {
  const s = raw.trim();
  if (!s) return { kind: "empty" };
  if (PAY_TOKEN_RE.test(s)) return { kind: "token", q: s };
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return { kind: "contact", q: s };
  if (/^(\+|00)\d{7,15}$/.test(s.replace(/[\s\-().]/g, ""))) return { kind: "contact", q: s };
  if (SARRAF_SLUG_RE.test(s)) return { kind: "slug", q: s };
  const h = s.replace(/^@/, "").toLowerCase();
  return isValidHandle(h) && !/^0x[0-9a-f]+$/.test(h) ? { kind: "handle", q: `@${h}` } : { kind: "invalid" };
}

/** Resolve a recipient. Signs in first (one prompt per 30 minutes). */
export function useResolve() {
  const session = useRampSession();
  return (q: string) => session.wrap(() => call<Recipient>("/directory/resolve", { q }));
}

/** A seal for one payment to the recipient `ref` stood for when it was confirmed. */
export function useSeal() {
  const session = useRampSession();
  return async (p: { q: string; ref: string; id: bigint; amount: bigint }) => {
    try {
      const body = { q: p.q, ref: p.ref, id: p.id.toString(), amount: p.amount.toString() };
      return (await session.wrap(() => call<{ seal: `0x${string}` }>("/pay/seal", body))).seal;
    } catch (e) {
      if (e instanceof DirectoryError && e.problem === "taken") throw new DirectoryError("changed");
      if (e instanceof DirectoryError && e.detail === "too many payments today") throw new DirectoryError("dayLimit");
      throw e;
    }
  };
}

/** A shop to order from. Its account comes with the answer: the order has to name it. */
export interface ShopTarget {
  open: boolean;
  self: boolean;
  shipDays?: number;
  account?: `0x${string}`;
}
export function useShopTargetCall() {
  const session = useRampSession();
  return (q: string) => session.wrap(() => call<ShopTarget>("/shop/target", { q }));
}

// ------------------------------------------------------------------ own name

interface Me {
  handle: string | null;
  /** The code this account's payers see; null = a sarraf; undefined = not asked yet. */
  code?: string | null;
}

const cacheKey = (a: string) => `dovizir.me.${a.toLowerCase()}`;
const ME_EVENT = "dovizir:me";

/** Remembered on this device so showing your own name never needs a sign-in. */
export function cachedMe(account: string | undefined): Me | null {
  if (!account) return null;
  try {
    const v = JSON.parse(localStorage.getItem(cacheKey(account)) ?? "null") as Me | null;
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export function rememberMe(account: string, me: Me) {
  try {
    const next = JSON.stringify(me);
    if (localStorage.getItem(cacheKey(account)) === next) return;
    localStorage.setItem(cacheKey(account), next);
    window.dispatchEvent(new Event(ME_EVENT));
  } catch {
    /* private mode: asked again next time */
  }
}

/**
 * Own @handle. Never starts a sign-in by itself: it reads the
 * device's copy, refreshes it while a read session is live, and `show()` (a
 * tap) signs in.
 */
export function useMe() {
  const { address } = useAccount();
  const session = useRampSession();
  const qc = useQueryClient();
  const [, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((n) => n + 1);
    window.addEventListener(ME_EVENT, on);
    return () => window.removeEventListener(ME_EVENT, on);
  }, []);
  const live = !!rampSessionFor(address);
  const q = useQuery<Me>({
    queryKey: ["directory-me", address],
    enabled: !!address && live,
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      const me = await call<Me>("/directory/me");
      rememberMe(address!, me);
      return me;
    },
  });
  const me = q.data ?? cachedMe(address);
  return {
    handle: me?.handle ?? null,
    code: me?.code,
    /** False = this device has not been told yet. */
    known: !!me,
    error: q.isError,
    show: async () => {
      const got = await session.wrap(() => call<Me>("/directory/me"));
      rememberMe(address!, got);
      qc.setQueryData(["directory-me", address], got);
      return got;
    },
  };
}

/** A fresh opaque pay target for an account without a handle. */
export function usePayToken(enabled: boolean) {
  const { address } = useAccount();
  const session = useRampSession();
  return useQuery({
    queryKey: ["pay-token", address],
    enabled: enabled && !!address,
    retry: false,
    // Tokens live 15 minutes; replace ours well before that.
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    queryFn: () => session.wrap(() => call<{ token: string; expiresAt: number }>("/directory/token", {})),
  });
}

/** Claim, release (own) or revoke (a member's; the maintainer: anybody's) a handle, signed by this wallet. */
export function useHandleAction() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  return async (action: HandleActionName, handle: string, account?: `0x${string}`) => {
    if (!address) throw new Error("not connected");
    const issuedAt = Math.floor(Date.now() / 1000);
    const message = { signer: address, account: account ?? address, handle, action, issuedAt: BigInt(issuedAt) };
    const signature = await signTypedDataAsync(buildHandleActionTypedData(message, getChainId(), getProtocolGuard()) as never);
    const me = await call<Me>("/directory/handle", { action: { ...message, issuedAt: String(issuedAt) }, signature });
    if (!account) rememberMe(address, { ...cachedMe(address), ...me });
    return me;
  };
}

/** Whose handle this is, for the maintainer's revoke (the server tells no other wallet). */
export function useHandleOwner() {
  const session = useRampSession();
  return (handle: string) =>
    session.wrap(async () => (await call<{ account: `0x${string}` }>(`/directory/handle/${encodeURIComponent(handle)}`)).account);
}

/** The sarraf behind an invite link's slug. */
export function useSarrafBySlug(slug: string | null) {
  return useQuery({
    queryKey: ["sarraf-slug", slug],
    enabled: !!slug,
    retry: 1,
    staleTime: Infinity,
    queryFn: () => call<{ address: `0x${string}`; name: string | null }>(`/sarraf-slug/${slug}`),
  });
}

/** What a sarraf is called: its certified name, else its slug. Never its address. */
export const sarrafLabel = (address: string, name?: string | null) => name || sarrafSlug(address);

/** Wallet and RPC errors quote addresses, hashes and calldata: cut them out. */
export const scrub = (text: string) => text.replace(/0x[0-9a-fA-F]{8,}/g, "…");
