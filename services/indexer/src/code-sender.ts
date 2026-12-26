/**
 * How recovery's one-time codes and alerts reach a phone or an inbox.
 *
 * To add a real SMS / email provider, implement {@link CodeSender} and select it
 * in {@link createCodeSender}. The contract:
 *   - `send` delivers ONE message to ONE destination and rejects if it could not;
 *   - `to` is the normalized number ("+<digits>") or address. Never log it, never
 *     store it: the indexer keeps only keyed hashes of contacts;
 *   - `code` (when present) goes into the message body and nowhere else;
 *   - the text must say who it is from and that the code must never be shared.
 * Provider credentials come from the environment (the secrets file), never the repo.
 *
 * Only two settings exist today (RECOVERY_CODE_SENDER):
 *   unset  phone + email recovery is OFF: its routes answer 503;
 *   "dev"  a demo sender that writes every message, code included, to the file
 *          RECOVERY_DEV_OUTBOX. It is refused at startup on every chain except a
 *          local anvil (31337) and Celo Sepolia (11142220).
 */
import { appendFileSync, chmodSync } from "node:fs";

export type MessageKind = "setup-code" | "recover-code" | "recovery-requested" | "recovery-started";

export interface OutgoingMessage {
  channel: "sms" | "email";
  to: string;
  kind: MessageKind;
  code?: string;
}

export interface CodeSender {
  send(m: OutgoingMessage): Promise<void>;
}

/** The only chains the dev sender may run on. Celo mainnet (42220) is not one. */
export const DEV_SENDER_CHAINS: readonly number[] = [31337, 11142220];

export function devSender(outbox: string): CodeSender {
  return {
    async send(m) {
      appendFileSync(outbox, `${JSON.stringify(m)}\n`, { mode: 0o600 });
      chmodSync(outbox, 0o600);
    },
  };
}

/**
 * The configured sender, or null when the feature is off. Throws (and so stops
 * the indexer) on an unknown setting, or on "dev" unless BOTH the configured
 * chain id and the one the RPC reports are test chains.
 */
export async function createCodeSender(
  env: Record<string, string | undefined>,
  chainId: number,
  rpcChainId: () => Promise<number>,
): Promise<CodeSender | null> {
  const kind = (env.RECOVERY_CODE_SENDER ?? "").trim();
  if (!kind) return null;
  if (kind !== "dev") throw new Error(`RECOVERY_CODE_SENDER=${kind}: no such sender (only "dev" exists; see code-sender.ts)`);
  const live = await rpcChainId().catch(() => {
    throw new Error("RECOVERY_CODE_SENDER=dev: cannot read the chain id from the RPC to prove this is a test chain");
  });
  for (const id of [chainId, live]) {
    if (!DEV_SENDER_CHAINS.includes(id)) throw new Error(`RECOVERY_CODE_SENDER=dev is refused on chain ${id}: test chains only`);
  }
  if (!env.RECOVERY_DEV_OUTBOX) throw new Error("RECOVERY_CODE_SENDER=dev needs RECOVERY_DEV_OUTBOX (a file path)");
  return devSender(env.RECOVERY_DEV_OUTBOX);
}
