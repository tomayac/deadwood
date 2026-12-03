/**
 * Copyright 2026 Thomas Steiner
 * SPDX-License-Identifier: Apache-2.0
 */

// Talks to the user's home server: handle parsing, OAuth, and API calls.

const APP_NAME = 'Deadwood';
const SCOPES = 'read:accounts read:follows write:follows';
const SESSION_KEY = 'deadwood:session';
const PENDING_KEY = 'deadwood:pending';

export class ApiError extends Error {
  constructor(status, message, response) {
    super(message);
    this.status = status;
    this.response = response;
  }
}

/**
 * Parses `@user@example.com`, `user@example.com`, `example.com`,
 * `https://example.com`, or `https://example.com/@user`.
 */
export function parseHandle(input) {
  let value = input.trim();
  if (!value) {
    return null;
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const match = url.pathname.match(/^\/@([^/@]+)/);
      return {
        username: match ? match[1] : null,
        domain: url.host.toLowerCase(),
      };
    } catch {
      return null;
    }
  }
  value = value.replace(/^@/, '').replace(/\/.*$/, '');
  const at = value.lastIndexOf('@');
  if (at > 0) {
    return {
      username: value.slice(0, at),
      domain: value.slice(at + 1).toLowerCase(),
    };
  }
  return { username: null, domain: value.toLowerCase() };
}

/**
 * Finds the host that serves the API for a handle. Handles like
 * `@user@example.com` can live on `social.example.com`, which WebFinger
 * reveals.
 */
export async function resolveHost(username, domain) {
  if (!username) {
    return domain;
  }
  try {
    const url = new URL(`https://${domain}/.well-known/webfinger`);
    url.searchParams.set('resource', `acct:${username}@${domain}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const data = await res.json();
      const self = data.links?.find(
        (link) => link.rel === 'self' && link.href?.startsWith('https://'),
      );
      if (self) {
        return new URL(self.href).host;
      }
    }
  } catch {
    // Fall back to the handle's domain.
  }
  return domain;
}

export async function api(
  host,
  path,
  { token, method = 'GET', body, signal } = {},
) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(
    path.startsWith('https://') ? path : `https://${host}${path}`,
    {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    },
  );
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      message = data.error_description || data.error || message;
    } catch {
      // Keep the status text.
    }
    throw new ApiError(res.status, message, res);
  }
  const data = res.status === 204 ? null : await res.json();
  return { data, res };
}

function nextLink(res) {
  const link = res.headers.get('Link');
  if (!link) {
    return null;
  }
  const match = link.match(/<([^>]+)>;\s*rel="next"/);
  return match ? match[1] : null;
}

/** Fetches every account `accountId` follows, calling `onPage` as it goes. */
export async function fetchFollowing(host, accountId, { token, onPage }) {
  const all = [];
  let path = `/api/v1/accounts/${accountId}/following?limit=80`;
  while (path) {
    const { data, res } = await api(host, path, { token });
    all.push(...data);
    onPage?.(all.length);
    path = data.length ? nextLink(res) : null;
  }
  return all;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** POSTs to an account action, waiting out rate limits. */
export async function accountAction(host, token, accountId, action) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return (
        await api(host, `/api/v1/accounts/${accountId}/${action}`, {
          token,
          method: 'POST',
        })
      ).data;
    } catch (err) {
      if (err.status !== 429) {
        throw err;
      }
      const reset = Date.parse(err.response.headers.get('X-RateLimit-Reset'));
      const wait = Number.isNaN(reset)
        ? 60_000
        : Math.max(1_000, reset - Date.now());
      await sleep(Math.min(wait, 5 * 60_000));
    }
  }
  throw new Error('Rate limited too many times.');
}

// OAuth

export function redirectUri() {
  return location.origin + location.pathname;
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function randomString() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function appKey(host) {
  return `deadwood:app:${host}:${redirectUri()}`;
}

async function getApp(host) {
  const cached = localStorage.getItem(appKey(host));
  if (cached) {
    return JSON.parse(cached);
  }
  const { data } = await api(host, '/api/v1/apps', {
    method: 'POST',
    body: {
      client_name: APP_NAME,
      redirect_uris: redirectUri(),
      scopes: SCOPES,
      website: redirectUri(),
    },
  });
  const app = { client_id: data.client_id, client_secret: data.client_secret };
  localStorage.setItem(appKey(host), JSON.stringify(app));
  return app;
}

export async function startLogin(host) {
  const app = await getApp(host);
  const verifier = randomString();
  const challenge = base64url(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  );
  const state = randomString();
  sessionStorage.setItem(
    PENDING_KEY,
    JSON.stringify({ host, state, verifier }),
  );
  const url = new URL(`https://${host}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: app.client_id,
    scope: SCOPES,
    redirect_uri: redirectUri(),
    response_type: 'code',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  location.assign(url);
}

/**
 * Completes the OAuth flow when the page loads with `?code=`. Returns the new
 * session, `null` when there is nothing to complete, or throws.
 */
export async function finishLogin() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const error = params.get('error');
  if (!code && !error) {
    return null;
  }
  history.replaceState(null, '', redirectUri());
  const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  sessionStorage.removeItem(PENDING_KEY);
  if (error) {
    throw new Error(params.get('error_description') || 'Sign-in was canceled.');
  }
  if (!pending || pending.state !== params.get('state')) {
    throw new Error('Sign-in could not be verified. Please try again.');
  }
  const app = await getApp(pending.host);
  try {
    const { data } = await api(pending.host, '/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        code,
        client_id: app.client_id,
        client_secret: app.client_secret,
        redirect_uri: redirectUri(),
        code_verifier: pending.verifier,
        scope: SCOPES,
      },
    });
    const session = { host: pending.host, token: data.access_token };
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return session;
  } catch (err) {
    // The server may have forgotten the app; register a fresh one next time.
    localStorage.removeItem(appKey(pending.host));
    throw err;
  }
}

export function loadSession() {
  return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
}

export async function logout(session) {
  localStorage.removeItem(SESSION_KEY);
  const app = JSON.parse(localStorage.getItem(appKey(session.host)) || 'null');
  if (!app) {
    return;
  }
  try {
    await api(session.host, '/oauth/revoke', {
      method: 'POST',
      body: { ...app, token: session.token },
    });
  } catch {
    // The token is gone locally either way.
  }
}
