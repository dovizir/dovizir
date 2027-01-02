import { beforeEach, describe, expect, it, vi } from "vitest";

const wallet = vi.hoisted(() => ({ status: "connected", tell: [] as ((a: { status: string }) => void)[] }));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ status: wallet.status }),
  watchAccount: (_c: unknown, { onChange }: { onChange: (a: { status: string }) => void }) => {
    wallet.tell.push(onChange);
    return () => void (wallet.tell = wallet.tell.filter((f) => f !== onChange));
  },
}));
import { whenConnected } from "./connected";

const config = {} as never;
const become = (status: string) => wallet.tell.forEach((f) => f({ status }));
beforeEach(() => void (wallet.tell = []));

describe("a signature is asked for only once the wallet can give it", () => {
  it("at once when it is connected, never without one", async () => {
    wallet.status = "connected";
    await whenConnected(config);
    wallet.status = "disconnected";
    await expect(whenConnected(config)).rejects.toThrow("not connected");
  });

  it("after a page load, when the remembered wallet is back", async () => {
    wallet.status = "reconnecting";
    const done = vi.fn();
    const p = whenConnected(config).then(done);
    become("connecting");
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    become("connected");
    await p;
    expect(wallet.tell).toHaveLength(0);
  });

  it("gives up when it does not come back", async () => {
    wallet.status = "reconnecting";
    const gone = whenConnected(config);
    become("disconnected");
    await expect(gone).rejects.toThrow("not connected");
    await expect(whenConnected(config, 5)).rejects.toThrow("not connected");
    expect(wallet.tell).toHaveLength(0);
  });
});
