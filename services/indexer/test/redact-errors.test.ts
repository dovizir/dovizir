import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { redactErrorReplies } from "../src/redact.js";

const URL_WITH_KEY = "https://rpc.example.com/v2/s3cretApiKey123";
const boom = (statusCode?: number) =>
  Object.assign(new Error(`HTTP request failed.\n\nURL: ${URL_WITH_KEY}`), statusCode ? { statusCode } : {});

describe("an error no route handled", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says nothing on 500, redacts a 4xx, and logs without the key", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = Fastify();
    redactErrorReplies(app);
    app.get("/throws", async () => {
      throw boom();
    });
    // viem puts a provider's 429 in `status`, not `statusCode`.
    app.get("/status", async () => {
      throw Object.assign(boom(), { status: 429 });
    });
    app.get("/client", async () => {
      throw boom(400);
    });

    for (const url of ["/throws", "/status"]) {
      const r = await app.inject({ url });
      expect(r.statusCode).toBe(500);
      expect(r.json()).toEqual({ error: "internal error" });
    }
    const c = await app.inject({ url: "/client" });
    expect(c.statusCode).toBe(400);
    expect(c.body).toContain("https://rpc.example.com/…");
    expect(c.body).not.toContain("s3cretApiKey123");
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain("s3cretApiKey123");
  });
});
