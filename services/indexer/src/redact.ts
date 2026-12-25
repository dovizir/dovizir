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
