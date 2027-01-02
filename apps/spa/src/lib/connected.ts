import type { Config } from "wagmi";
import { getAccount, watchAccount } from "wagmi/actions";

/**
 * After a page load the remembered address is there at once, but the wallet
 * behind it is not: asked to sign while it reconnects, it throws without ever
 * showing a prompt. Resolves as soon as it can sign; rejects when there is no
 * wallet, or none within `ms`.
 */
export function whenConnected(config: Config, ms = 10_000): Promise<void> {
  const waiting = (s: string) => s === "reconnecting" || s === "connecting";
  const { status } = getAccount(config);
  if (status === "connected") return Promise.resolve();
  if (!waiting(status)) return Promise.reject(new Error("not connected"));
  return new Promise((resolve, reject) => {
    const end = (e?: Error) => {
      clearTimeout(timer);
      stop();
      if (e) reject(e);
      else resolve();
    };
    const timer = setTimeout(() => end(new Error("not connected")), ms);
    const stop = watchAccount(config, {
      onChange: (a) => {
        if (a.status === "connected") end();
        else if (!waiting(a.status)) end(new Error("not connected"));
      },
    });
  });
}
