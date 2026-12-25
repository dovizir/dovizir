import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { registerSerialRoutes } from "../src/serials-routes.js";

const serial = `0x${"1".repeat(64)}`;
const app = (enabled: boolean) => {
  const a = Fastify();
  registerSerialRoutes(a, { db: openDb(":memory:"), enabled, now: () => 1 });
  return a;
};
const post = (a: ReturnType<typeof app>, payload: string) =>
  a.inject({ method: "POST", url: "/serials", payload: { serial, payload } });

describe("/serials", () => {
  it("is not served while offline notes are off", async () => {
    const a = app(false);
    expect((await post(a, "x")).statusCode).toBe(404);
    expect((await a.inject({ url: "/serials/pending" })).statusCode).toBe(404);
    expect((await a.inject({ url: `/serials/${serial}` })).statusCode).toBe(404);
  });
  it("when enabled, stores a small transcript only", async () => {
    const a = app(true);
    expect((await post(a, "x".repeat(32_769))).statusCode).toBe(400);
    expect((await post(a, "x")).statusCode).toBe(201);
  });
});
