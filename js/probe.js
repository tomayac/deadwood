/**
 * Copyright 2026 Thomas Steiner
 * SPDX-License-Identifier: Apache-2.0
 */

// Checks the servers of followed accounts directly: whether they still
// respond, and what they say about the account's latest post.

const TIMEOUT = 12_000;

// Software whose `/api/v1/accounts/lookup` answers 404 for unknown accounts.
const MASTODON_API =
  /^(mastodon|hometown|glitch|fedibird|kmyblue|pleroma|akkoma)/i;

/**
 * Returns `{ status, software, apiHost }`, where `status` is `ok` (a fediverse
 * server answered), `unverified` (something answered, but without NodeInfo, for
 * example a server without CORS or a parked domain), or `down` (nothing
 * answered at all).
 */
export async function probeServer(domain) {
  try {
    const res = await fetch(`https://${domain}/.well-known/nodeinfo`, {
      signal: AbortSignal.timeout(TIMEOUT),
      credentials: 'omit',
    });
    if (res.ok) {
      const index = await res.json();
      const links = (index.links || []).filter((link) =>
        link.href?.startsWith('https://'),
      );
      const link = links.at(-1);
      if (link) {
        const apiHost = new URL(link.href).host;
        let software = null;
        try {
          const info = await (
            await fetch(link.href, {
              signal: AbortSignal.timeout(TIMEOUT),
              credentials: 'omit',
            })
          ).json();
          software = info.software?.name || null;
        } catch {
          // The server is up even if its NodeInfo document is broken.
        }
        return { status: 'ok', software, apiHost };
      }
    }
  } catch {
    // Fall through to the opaque probe.
  }
  // An opaque request resolves for any HTTP response, and rejects only on
  // network-level failures: DNS, refused connections, TLS errors, timeouts.
  for (const path of ['/', '/.well-known/nodeinfo']) {
    try {
      await fetch(`https://${domain}${path}`, {
        mode: 'no-cors',
        signal: AbortSignal.timeout(TIMEOUT),
        credentials: 'omit',
        cache: 'no-store',
      });
      return { status: 'unverified', software: null, apiHost: null };
    } catch {
      // Try the next path.
    }
  }
  return { status: 'down', software: null, apiHost: null };
}

/**
 * Asks the account's own server about it. Returns `{ lastStatusAt,
 * statusesCount }`, `{ gone: true }`, `{ throttled: true }`, or `null` when
 * the server can't tell.
 */
export async function lookupRemote(server, username) {
  if (!server.apiHost) {
    return null;
  }
  const url = new URL(`https://${server.apiHost}/api/v1/accounts/lookup`);
  url.searchParams.set('acct', username);
  let res;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT),
      credentials: 'omit',
    });
  } catch {
    return null;
  }
  if (res.status === 429) {
    return { throttled: true };
  }
  if (
    res.status === 410 ||
    (res.status === 404 && MASTODON_API.test(server.software || ''))
  ) {
    return { gone: true };
  }
  if (!res.ok) {
    return null;
  }
  try {
    const data = await res.json();
    if (data.suspended) {
      return { gone: true };
    }
    return {
      lastStatusAt: data.last_status_at || null,
      statusesCount: data.statuses_count ?? null,
    };
  } catch {
    return null;
  }
}

/** Runs `fn` over `items` with at most `limit` calls in flight. */
export async function pool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      await fn(items[next++]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}
