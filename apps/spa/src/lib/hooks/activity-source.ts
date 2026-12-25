/**
 * Where the consumer home's "Recent activity" comes from. The home screen
 * must NEVER start a sign-in (passkey prompt) by itself:
 *   - a read session is already live → the indexer (full history), one call;
 *   - otherwise → the RPC scan (last few hours, no prompt), and `full: false`
 *     so the card offers a "Show recent activity" button that signs in on tap.
 * Pure (deps injected) so the no-prompt rule is unit-tested.
 */
export interface ActivitySourceDeps<T> {
  /** Is a read session live for this account? Must not start one. */
  sessionLive: () => boolean;
  /** GET /member/:addr/activity with the live session. */
  fromIndexer: () => Promise<T[]>;
  /** The no-prompt RPC fallback. */
  fromRpc: () => Promise<T[]>;
}

export async function loadActivity<T>(d: ActivitySourceDeps<T>): Promise<{ items: T[]; full: boolean }> {
  if (d.sessionLive()) {
    try {
      return { items: await d.fromIndexer(), full: true };
    } catch {
      // indexer down or the session expired under us: the quick glance below
    }
  }
  try {
    return { items: await d.fromRpc(), full: false };
  } catch {
    return { items: [], full: false };
  }
}
