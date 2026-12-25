import { format } from "node:util";
import type { FastifyError, FastifyInstance } from "fastify";

/**
 * Strip secrets from text bound for logs. viem errors embed the full transport
 * URL ("URL: https://<rpc>/<api key>"), and paid RPC keys live in the URL path,
 * query or userinfo: every URL is cut to scheme://host, after blanking each
 * literal secret. Same rule as ops/prod/health-lib.mjs redact().
 */
export function redact(text: string, secrets: Array<string | undefined> = []): string {
  let out = String(text);
  for (const x of secrets) if (x && x.length >= 8) out = out.split(x).join("<redacted>");
  return out.replace(/\b(https?|wss?):\/\/([^\s/"'?#]+)[^\s"']*/gi, (_m, p: string, host: string) => `${p}://${host.replace(/^.*@/, "")}/…`);
}

const rpcSecrets = () => [process.env.RPC_URL, process.env.NEXT_PUBLIC_RPC_URL];

/**
 * The one choke point for process output: every console line, and the last
 * words of a crash (Node prints those itself, past console), is redacted.
 */
export function redactProcessOutput(): void {
  for (const k of ["log", "info", "warn", "error", "debug"] as const) {
    const write = console[k].bind(console);
    console[k] = (...args: unknown[]) => write(redact(format(...args), rpcSecrets()));
  }
  const die = (e: unknown) => {
    console.error(e);
    process.exit(1);
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
}

/**
 * The one choke point for replies to errors no route handled (Fastify would
 * otherwise send the message as is). A 4xx keeps its redacted message;
 * anything else says nothing about its cause, which goes to the log. Call
 * before registering routes.
 */
export function redactErrorReplies(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (code < 500) return reply.code(code).send({ error: redact(err.message, rpcSecrets()) });
    console.error(`[api] ${req.method} ${req.routeOptions.url ?? "?"}: ${redact(err.stack ?? err.message, rpcSecrets())}`);
    return reply.code(500).send({ error: "internal error" });
  });
}
