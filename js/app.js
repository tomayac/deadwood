/**
 * Copyright 2026 Thomas Steiner
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApiError,
  accountAction,
  api,
  fetchFollowing,
  finishLogin,
  loadSession,
  logout,
  parseHandle,
  resolveHost,
  startLogin,
} from './mastodon.js';
import { lookupRemote, pool, probeServer } from './probe.js';

const DAY = 86_400_000;
// A remote post this much newer than what the home server saw suggests the
// home server no longer receives the account's posts.
const STALE_GAP = 14 * DAY;
const RECENT = 30 * DAY;

const THRESHOLDS = [
  [30, '1 month'],
  [91, '3 months'],
  [182, '6 months'],
  [365, '1 year'],
  [730, '2 years'],
];

const SORTS = {
  'last-asc': 'Last post, oldest first',
  'last-desc': 'Last post, newest first',
  'follow-desc': 'Followed most recently',
  'follow-asc': 'Followed longest ago',
  name: 'Name',
  server: 'Server',
  posts: 'Fewest posts',
};

const FILTERS = [
  ['deadwood', 'Deadwood', 'Dormant, moved, gone, or on a server that is down'],
  ['dormant', 'Dormant', 'No posts within the chosen period'],
  ['never', 'Never posted', 'No posts at all'],
  ['moved', 'Moved', 'Moved to a new account'],
  ['down', 'Server down', 'Their server does not respond'],
  ['gone', 'Account gone', 'Deleted or suspended on their own server'],
  [
    'stale',
    'Out of sync',
    'Posting on their server, but your server has not seen it',
  ],
  ['kept', 'Kept', 'Accounts you marked to keep'],
  ['all', 'All', 'Everyone you follow'],
];

const PREFS_KEY = 'deadwood:prefs';
const HANDLE_KEY = 'deadwood:handle';

const $ = (selector) => document.querySelector(selector);

const ui = {
  start: $('#start'),
  form: $('#login-form'),
  handle: $('#handle'),
  startError: $('#start-error'),
  app: $('#app'),
  meAvatar: $('#me-avatar'),
  meName: $('#me-name'),
  meInfo: $('#me-info'),
  mode: $('#mode'),
  reload: $('#reload'),
  recheck: $('#recheck'),
  signOut: $('#sign-out'),
  progress: $('#progress'),
  chips: $('#chips'),
  threshold: $('#threshold'),
  sort: $('#sort'),
  search: $('#search'),
  list: $('#list'),
  empty: $('#empty'),
  bulkCount: $('#bulk-count'),
  selectAll: $('#select-all'),
  clear: $('#clear'),
  exportCsv: $('#export'),
  unfollow: $('#unfollow'),
  confirm: $('#confirm'),
  confirmTitle: $('#confirm-title'),
  confirmList: $('#confirm-list'),
  backup: $('#backup'),
};

const prefs = {
  filter: 'deadwood',
  threshold: 182,
  sort: 'last-asc',
  ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'),
};

const state = {
  // `{ host, token }` when signed in, `null` when only looking.
  session: null,
  host: null,
  homeDomain: null,
  owner: null,
  rows: [],
  servers: new Map(),
  keep: new Set(),
  selected: new Set(),
  query: '',
  // Bumped on every (re)load so that stale background checks stop.
  generation: 0,
  // Bumped when something that affects every row changes.
  epoch: 0,
  busy: false,
};

const rowElements = new Map();

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeZone: 'UTC',
});
const relativeFormat = new Intl.RelativeTimeFormat(undefined, {
  numeric: 'auto',
});
const numberFormat = new Intl.NumberFormat();

function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

function keepKey() {
  return `deadwood:keep:${state.owner}`;
}

function saveKeep() {
  localStorage.setItem(keepKey(), JSON.stringify([...state.keep]));
}

function parseDate(value) {
  if (!value) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function relative(ms) {
  const days = Math.round((ms - Date.now()) / DAY);
  if (Math.abs(days) < 31) {
    return relativeFormat.format(days, 'day');
  }
  if (Math.abs(days) < 365) {
    return relativeFormat.format(Math.round(days / 30.44), 'month');
  }
  return relativeFormat.format(Math.round(days / 365.25), 'year');
}

function toRow(account, index) {
  const [username, domain = state.homeDomain] = account.acct.split('@');
  return {
    id: account.id,
    acct: `${username}@${domain}`,
    username,
    domain,
    local: !account.acct.includes('@'),
    name: account.display_name || username,
    emojis: account.emojis || [],
    avatar: account.avatar_static || account.avatar,
    url: account.url,
    homeLast: parseDate(account.last_status_at),
    remoteLast: null,
    statusesCount: account.statuses_count ?? 0,
    moved: account.moved
      ? {
          id: account.moved.id,
          acct: account.moved.acct,
          url: account.moved.url,
        }
      : null,
    followedNew: false,
    gone: Boolean(account.suspended),
    bot: Boolean(account.bot),
    // The API lists follows newest first.
    index,
    // `pending`, `checked`, `skipped`, or `failed`.
    remote: account.acct.includes('@') ? 'pending' : 'local',
    version: 0,
  };
}

function lastPosted(row) {
  return Math.max(row.homeLast ?? 0, row.remoteLast ?? 0) || null;
}

function isStale(row) {
  return (
    row.remoteLast !== null &&
    (row.homeLast === null || row.remoteLast - row.homeLast > STALE_GAP)
  );
}

function flags(row) {
  const last = lastPosted(row);
  const server = state.servers.get(row.domain);
  // Ad blockers and firewalls can make a live server look down from the
  // browser. A recent post seen by the home server proves it is alive.
  const unreachable = server?.status === 'down';
  const recentlySeen = row.homeLast && Date.now() - row.homeLast < RECENT;
  return {
    never: !last && !row.statusesCount,
    dormant: !last || Date.now() - last > prefs.threshold * DAY,
    moved: Boolean(row.moved),
    down: unreachable && !recentlySeen,
    blocked: unreachable && recentlySeen,
    unverified: server?.status === 'unverified',
    gone: row.gone,
    stale: isStale(row),
    kept: state.keep.has(row.acct),
  };
}

function matches(f, filter) {
  if (filter === 'all') {
    return true;
  }
  if (filter === 'kept') {
    return f.kept;
  }
  if (f.kept) {
    return false;
  }
  if (filter === 'deadwood') {
    return f.dormant || f.moved || f.down || f.gone;
  }
  return f[filter];
}

const sorters = {
  'last-asc': (a, b) => (lastPosted(a) ?? 0) - (lastPosted(b) ?? 0),
  'last-desc': (a, b) => (lastPosted(b) ?? 0) - (lastPosted(a) ?? 0),
  'follow-desc': (a, b) => a.index - b.index,
  'follow-asc': (a, b) => b.index - a.index,
  name: (a, b) => a.name.localeCompare(b.name),
  server: (a, b) =>
    a.domain.localeCompare(b.domain) || a.username.localeCompare(b.username),
  posts: (a, b) => a.statusesCount - b.statusesCount,
};

function setProgress(text) {
  ui.progress.textContent = text;
  ui.progress.hidden = !text;
}

// Rendering

function appendName(parent, row) {
  const emojis = new Map(row.emojis.map((e) => [e.shortcode, e]));
  row.name.split(/:([\w+-]+):/).forEach((part, i) => {
    const emoji = i % 2 ? emojis.get(part) : null;
    if (emoji) {
      const img = document.createElement('img');
      img.className = 'emoji';
      img.src = emoji.static_url || emoji.url;
      img.alt = `:${part}:`;
      img.loading = 'lazy';
      parent.append(img);
    } else {
      parent.append(i % 2 ? `:${part}:` : part);
    }
  });
}

function badge(text, kind, title) {
  const span = document.createElement('span');
  span.className = `badge ${kind}`;
  span.textContent = text;
  if (title) {
    span.title = title;
  }
  return span;
}

function buildRow(row) {
  const f = flags(row);
  const el = document.createElement('li');
  el.className = 'row';
  el.dataset.id = row.id;

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'select';
  checkbox.checked = state.selected.has(row.id);
  checkbox.setAttribute('aria-label', `Select ${row.acct}`);

  const avatar = document.createElement('img');
  avatar.className = 'avatar';
  avatar.src = row.avatar;
  avatar.alt = '';
  avatar.loading = 'lazy';
  avatar.width = avatar.height = 44;
  avatar.onerror = () => avatar.classList.add('broken');

  const who = document.createElement('div');
  who.className = 'who';
  const name = document.createElement('a');
  name.className = 'name';
  name.href = row.url;
  name.target = '_blank';
  name.rel = 'noopener noreferrer';
  appendName(name, row);
  const acct = document.createElement('span');
  acct.className = 'acct';
  acct.textContent = `@${row.acct}`;
  const badges = document.createElement('div');
  badges.className = 'badges';
  if (f.never) {
    badges.append(badge('Never posted', 'warn'));
  }
  if (f.moved) {
    const moved = document.createElement('span');
    moved.className = 'badge warn';
    moved.append('Moved to ');
    const link = document.createElement('a');
    link.href = row.moved.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `@${row.moved.acct}`;
    moved.append(link);
    badges.append(moved);
    if (state.session) {
      const follow = document.createElement('button');
      follow.className = 'follow-new small';
      follow.textContent = row.followedNew ? 'Following new' : 'Follow new';
      follow.disabled = row.followedNew;
      badges.append(follow);
    }
  }
  if (f.down) {
    badges.append(
      badge(
        'Server down',
        'bad',
        `${row.domain} did not respond, and your server has not seen a post from this account in the last month. The server may be gone for good, or just having a bad day.`,
      ),
    );
  }
  if (f.blocked) {
    badges.append(
      badge(
        'Unreachable from here',
        'muted',
        `Your browser could not reach ${row.domain}, but your server saw a recent post, so it is alive. An ad blocker or firewall may block it.`,
      ),
    );
  }
  if (f.gone) {
    badges.append(
      badge(
        'Account gone',
        'bad',
        'Their own server says this account was deleted or suspended.',
      ),
    );
  }
  if (f.stale) {
    badges.append(
      badge(
        'Out of sync',
        'info',
        `Their server reports a post on ${dateFormat.format(row.remoteLast)}, ` +
          `but your server last saw one ${
            row.homeLast ? `on ${dateFormat.format(row.homeLast)}` : 'never'
          }. Your follow may be broken on their end. Unfollowing and following again can fix it.`,
      ),
    );
  }
  if (f.unverified) {
    badges.append(
      badge(
        'Unverified server',
        'muted',
        `${row.domain} responds, but would not say which software it runs.`,
      ),
    );
  }
  if (row.bot) {
    badges.append(badge('Bot', 'muted'));
  }
  who.append(name, acct, badges);

  const last = document.createElement('div');
  last.className = 'last';
  const lastMs = lastPosted(row);
  const rel = document.createElement('span');
  rel.className = 'rel';
  const abs = document.createElement('span');
  abs.className = 'abs';
  if (lastMs) {
    rel.textContent = relative(lastMs);
    abs.textContent = dateFormat.format(lastMs);
  } else {
    rel.textContent = row.statusesCount ? 'Unknown' : 'Never';
    abs.textContent = row.statusesCount ? 'no recent post seen' : '';
  }
  if (row.remote === 'checked') {
    last.title = 'Confirmed with their own server';
    abs.textContent = abs.textContent ? `${abs.textContent} ✓` : 'confirmed ✓';
  }
  last.append(rel, abs);

  const posts = document.createElement('div');
  posts.className = 'posts';
  posts.textContent = `${numberFormat.format(row.statusesCount)} posts`;

  const keep = document.createElement('button');
  keep.className = 'keep small';
  keep.setAttribute('aria-pressed', String(f.kept));
  keep.textContent = f.kept ? 'Kept' : 'Keep';
  keep.title = f.kept
    ? 'Stop keeping this account'
    : 'Keep this account out of the Deadwood lists';

  el.append(checkbox, avatar, who, last, posts, keep);
  el.dataset.version = `${row.version}:${state.epoch}`;
  return el;
}

function visibleRows() {
  const q = state.query.toLowerCase();
  return state.rows
    .filter((row) => matches(flags(row), prefs.filter))
    .filter(
      (row) =>
        !q ||
        row.acct.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q),
    )
    .sort(sorters[prefs.sort] || sorters['last-asc']);
}

function renderChips() {
  const counts = Object.fromEntries(FILTERS.map(([key]) => [key, 0]));
  for (const row of state.rows) {
    const f = flags(row);
    for (const [key] of FILTERS) {
      if (matches(f, key)) {
        counts[key]++;
      }
    }
  }
  ui.chips.replaceChildren(
    ...FILTERS.filter(
      ([key]) =>
        counts[key] ||
        key === prefs.filter ||
        ['deadwood', 'all'].includes(key),
    ).map(([key, label, title]) => {
      const button = document.createElement('button');
      button.className = 'chip';
      button.dataset.filter = key;
      button.title = title;
      button.setAttribute('aria-pressed', String(key === prefs.filter));
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = numberFormat.format(counts[key]);
      button.append(label, ' ', count);
      return button;
    }),
  );
}

function renderBulk() {
  const n = state.selected.size;
  ui.bulkCount.textContent = n
    ? `${numberFormat.format(n)} selected`
    : 'None selected';
  ui.clear.disabled = !n;
  ui.unfollow.disabled = !n || !state.session || state.busy;
  ui.unfollow.textContent = n
    ? `Unfollow ${numberFormat.format(n)}`
    : 'Unfollow';
  ui.unfollow.title = state.session ? '' : 'Sign in to unfollow';
  ui.exportCsv.textContent = n ? 'Export selected' : 'Export shown';
}

function render() {
  renderChips();
  const rows = visibleRows();
  const elements = rows.map((row) => {
    let el = rowElements.get(row.id);
    if (!el || el.dataset.version !== `${row.version}:${state.epoch}`) {
      el = buildRow(row);
      rowElements.set(row.id, el);
    }
    return el;
  });
  ui.list.replaceChildren(...elements);
  ui.empty.hidden = rows.length > 0;
  renderBulk();
}

let renderTimer = null;
function scheduleRender() {
  if (!renderTimer) {
    renderTimer = setTimeout(() => {
      renderTimer = null;
      render();
    }, 400);
  }
}

function invalidateAll() {
  state.epoch++;
}

// Server checks

async function checkServers() {
  const generation = state.generation;
  const stillCurrent = () => generation === state.generation;
  const remoteRows = state.rows.filter((row) => !row.local);
  const domains = [...new Set(remoteRows.map((row) => row.domain))].filter(
    (domain) => state.servers.get(domain)?.status !== 'ok',
  );
  ui.recheck.disabled = true;

  let done = 0;
  await pool(domains, 8, async (domain) => {
    if (!stillCurrent()) {
      return;
    }
    const result = await probeServer(domain);
    if (!stillCurrent()) {
      return;
    }
    state.servers.set(domain, result);
    done++;
    setProgress(
      `Checking whether their servers still respond… ${done} of ${domains.length}`,
    );
    for (const row of remoteRows) {
      if (row.domain === domain) {
        row.version++;
      }
    }
    scheduleRender();
  });

  // Interleave lookups across servers so that no single server gets all of
  // them at once, which keeps rate limits at bay.
  const byDomain = new Map();
  for (const row of remoteRows) {
    const server = state.servers.get(row.domain);
    if (row.remote === 'checked' || row.gone) {
      continue;
    }
    if (server?.status !== 'ok' || !server.apiHost) {
      row.remote = 'skipped';
      continue;
    }
    server.throttled = false;
    if (!byDomain.has(row.domain)) {
      byDomain.set(row.domain, []);
    }
    byDomain.get(row.domain).push(row);
  }
  const queue = [];
  const groups = [...byDomain.values()];
  for (let i = 0; groups.some((group) => i < group.length); i++) {
    for (const group of groups) {
      if (i < group.length) {
        queue.push(group[i]);
      }
    }
  }

  done = 0;
  await pool(queue, 6, async (row) => {
    if (!stillCurrent()) {
      return;
    }
    const server = state.servers.get(row.domain);
    if (server.throttled) {
      row.remote = 'skipped';
    } else {
      const result = await lookupRemote(server, row.username);
      if (!stillCurrent()) {
        return;
      }
      if (result?.throttled) {
        server.throttled = true;
        row.remote = 'skipped';
      } else if (result?.gone) {
        row.gone = true;
        row.remote = 'checked';
      } else if (result) {
        row.remoteLast = parseDate(result.lastStatusAt);
        // The home server only counts posts it received, so the account's
        // own server knows the real total.
        row.statusesCount = Math.max(
          row.statusesCount,
          result.statusesCount ?? 0,
        );
        row.remote = 'checked';
      } else {
        row.remote = 'failed';
      }
    }
    row.version++;
    done++;
    setProgress(
      `Asking their servers when they last posted… ${done} of ${queue.length}`,
    );
    scheduleRender();
  });

  if (!stillCurrent()) {
    return;
  }
  const down = [...state.servers.values()].filter(
    (server) => server.status === 'down',
  ).length;
  const checked = state.rows.filter((row) => row.remote === 'checked').length;
  setProgress(
    `Checked ${numberFormat.format(domains.length)} servers` +
      (down ? ` (${numberFormat.format(down)} not responding)` : '') +
      ` and confirmed ${numberFormat.format(checked)} of ${numberFormat.format(remoteRows.length)} remote accounts with their own server.`,
  );
  ui.recheck.disabled = false;
  render();
}

// Loading

function showStart(error) {
  ui.app.hidden = true;
  ui.start.hidden = false;
  ui.startError.textContent = error || '';
  ui.startError.hidden = !error;
}

function showOwner(account, host) {
  ui.app.hidden = false;
  ui.start.hidden = true;
  ui.meAvatar.src = account.avatar_static || account.avatar;
  ui.meName.replaceChildren();
  appendName(ui.meName, {
    name: account.display_name || account.username,
    emojis: account.emojis || [],
  });
  ui.meInfo.textContent = `@${account.username}@${state.homeDomain}`;
  ui.mode.textContent = state.session
    ? `Signed in on ${host}`
    : 'Looking without signing in. Sign in to unfollow.';
  ui.signOut.textContent = state.session ? 'Sign out' : 'Start over';
}

async function load(account, token) {
  state.generation++;
  state.owner = `${account.username}@${state.homeDomain}`;
  state.keep = new Set(JSON.parse(localStorage.getItem(keepKey()) || '[]'));
  state.rows = [];
  state.servers = new Map();
  state.selected.clear();
  rowElements.clear();
  showOwner(account, state.host);
  render();

  setProgress('Loading the accounts you follow…');
  const following = await fetchFollowing(state.host, account.id, {
    token,
    onPage: (n) =>
      setProgress(`Loading the accounts you follow… ${numberFormat.format(n)}`),
  });
  if (!following.length && account.following_count > 0) {
    throw new Error(
      'This account hides who it follows. Sign in to see your own follows.',
    );
  }
  state.rows = following.map(toRow);
  const servers = new Set(state.rows.map((row) => row.domain)).size;
  ui.meInfo.textContent = `@${state.owner} · follows ${numberFormat.format(
    state.rows.length,
  )} accounts on ${numberFormat.format(servers)} servers`;
  render();
  checkServers();
}

async function loadSignedIn(session) {
  state.session = session;
  state.host = session.host;
  state.homeDomain = session.host;
  ui.app.hidden = false;
  ui.start.hidden = true;
  setProgress(`Connecting to ${session.host}…`);
  let account;
  try {
    ({ data: account } = await api(
      session.host,
      '/api/v1/accounts/verify_credentials',
      { token: session.token },
    ));
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      localStorage.removeItem('deadwood:session');
      throw new Error('Your session expired. Please sign in again.');
    }
    throw err;
  }
  await load(account, session.token);
}

async function loadReadOnly(username, domain) {
  state.session = null;
  ui.app.hidden = false;
  ui.start.hidden = true;
  setProgress(`Looking up @${username}@${domain}…`);
  state.host = await resolveHost(username, domain);
  state.homeDomain = domain;
  let account;
  try {
    ({ data: account } = await api(
      state.host,
      `/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`,
    ));
  } catch (err) {
    if (err instanceof ApiError && [401, 403].includes(err.status)) {
      throw new Error(
        `${state.host} only answers signed-in users. Sign in to continue.`,
      );
    }
    if (err instanceof ApiError && err.status === 404) {
      throw new Error(`Could not find @${username}@${domain}.`);
    }
    throw err;
  }
  await load(account);
}

function friendly(err) {
  if (err instanceof TypeError) {
    return 'Could not reach that server. Check the address and try again.';
  }
  return err.message || String(err);
}

// Unfollowing and export

function csvFor(rows) {
  return (
    'Account address,Show boosts,Notify on new posts,Languages\n' +
    rows.map((row) => `${row.acct},true,false,\n`).join('')
  );
}

function download(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function selectedRows() {
  return state.rows.filter((row) => state.selected.has(row.id));
}

function askToUnfollow() {
  const rows = selectedRows();
  if (!rows.length || !state.session) {
    return;
  }
  ui.confirmTitle.textContent = `Unfollow ${numberFormat.format(rows.length)} ${
    rows.length === 1 ? 'account' : 'accounts'
  }?`;
  ui.confirmList.replaceChildren(
    ...rows.map((row) => {
      const li = document.createElement('li');
      li.textContent = `@${row.acct}`;
      return li;
    }),
  );
  ui.confirm.returnValue = '';
  ui.confirm.showModal();
}

async function unfollowSelected() {
  const rows = selectedRows();
  if (ui.backup.checked) {
    download(`deadwood-unfollowed-${today()}.csv`, csvFor(rows));
  }
  state.busy = true;
  renderBulk();
  const failed = [];
  let done = 0;
  for (const row of rows) {
    setProgress(
      `Unfollowing ${numberFormat.format(done + 1)} of ${numberFormat.format(rows.length)}: @${row.acct}`,
    );
    try {
      await accountAction(
        state.session.host,
        state.session.token,
        row.id,
        'unfollow',
      );
      state.rows = state.rows.filter((r) => r !== row);
      state.selected.delete(row.id);
      rowElements.delete(row.id);
    } catch (err) {
      failed.push(`@${row.acct} (${friendly(err)})`);
    }
    done++;
    scheduleRender();
  }
  state.busy = false;
  const ok = rows.length - failed.length;
  setProgress(
    `Unfollowed ${numberFormat.format(ok)} ${ok === 1 ? 'account' : 'accounts'}.` +
      (failed.length ? ` Failed: ${failed.join(', ')}.` : ''),
  );
  render();
}

// Events

ui.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const look = event.submitter?.value === 'look';
  const parsed = parseHandle(ui.handle.value);
  if (!parsed?.domain || !parsed.domain.includes('.')) {
    showStart('Enter your handle, like @you@mastodon.social, or your server.');
    return;
  }
  localStorage.setItem(HANDLE_KEY, ui.handle.value.trim());
  ui.startError.hidden = true;
  try {
    if (look) {
      if (!parsed.username) {
        showStart(
          'To look without signing in, enter a full handle, like @you@mastodon.social.',
        );
        return;
      }
      await loadReadOnly(parsed.username, parsed.domain);
    } else {
      for (const button of ui.form.querySelectorAll('button')) {
        button.disabled = true;
      }
      await startLogin(await resolveHost(parsed.username, parsed.domain));
    }
  } catch (err) {
    for (const button of ui.form.querySelectorAll('button')) {
      button.disabled = false;
    }
    showStart(friendly(err));
  }
});

ui.chips.addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) {
    return;
  }
  prefs.filter = chip.dataset.filter;
  savePrefs();
  // Only keep selections the new view shows, so nothing hidden gets
  // unfollowed by accident.
  const shown = new Set(visibleRows().map((row) => row.id));
  for (const id of state.selected) {
    if (!shown.has(id)) {
      state.selected.delete(id);
      const row = state.rows.find((r) => r.id === id);
      if (row) {
        row.version++;
      }
    }
  }
  render();
});

ui.threshold.addEventListener('change', () => {
  prefs.threshold = Number(ui.threshold.value);
  savePrefs();
  invalidateAll();
  render();
});

ui.sort.addEventListener('change', () => {
  prefs.sort = ui.sort.value;
  savePrefs();
  render();
});

ui.search.addEventListener('input', () => {
  state.query = ui.search.value.trim();
  render();
});

ui.list.addEventListener('change', (event) => {
  if (!event.target.matches('.select')) {
    return;
  }
  const id = event.target.closest('.row').dataset.id;
  if (event.target.checked) {
    state.selected.add(id);
  } else {
    state.selected.delete(id);
  }
  const row = state.rows.find((r) => r.id === id);
  row.version++;
  event.target.closest('.row').dataset.version =
    `${row.version}:${state.epoch}`;
  renderBulk();
});

ui.list.addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button) {
    return;
  }
  const id = button.closest('.row').dataset.id;
  const row = state.rows.find((r) => r.id === id);
  if (button.matches('.keep')) {
    if (state.keep.has(row.acct)) {
      state.keep.delete(row.acct);
    } else {
      state.keep.add(row.acct);
      state.selected.delete(row.id);
    }
    saveKeep();
    row.version++;
    render();
  } else if (button.matches('.follow-new')) {
    button.disabled = true;
    try {
      await accountAction(
        state.session.host,
        state.session.token,
        row.moved.id,
        'follow',
      );
      row.followedNew = true;
    } catch (err) {
      setProgress(`Could not follow @${row.moved.acct}: ${friendly(err)}`);
    }
    row.version++;
    render();
  }
});

ui.selectAll.addEventListener('click', () => {
  for (const row of visibleRows()) {
    state.selected.add(row.id);
    row.version++;
  }
  render();
});

ui.clear.addEventListener('click', () => {
  for (const row of state.rows) {
    if (state.selected.delete(row.id)) {
      row.version++;
    }
  }
  render();
});

ui.exportCsv.addEventListener('click', () => {
  const rows = state.selected.size ? selectedRows() : visibleRows();
  download(`deadwood-${prefs.filter}-${today()}.csv`, csvFor(rows));
});

ui.unfollow.addEventListener('click', askToUnfollow);

ui.confirm.addEventListener('close', () => {
  if (ui.confirm.returnValue === 'ok') {
    unfollowSelected();
  }
});

ui.recheck.addEventListener('click', () => {
  for (const row of state.rows) {
    if (row.remote !== 'local' && row.remote !== 'checked') {
      row.remote = 'pending';
    }
  }
  checkServers();
});

ui.reload.addEventListener('click', () => init());

ui.signOut.addEventListener('click', async () => {
  state.generation++;
  if (state.session) {
    await logout(state.session);
  }
  state.session = null;
  state.rows = [];
  rowElements.clear();
  setProgress('');
  showStart();
});

// Startup

function fillSelect(select, options, value) {
  select.replaceChildren(
    ...options.map(([key, label]) => new Option(label, key)),
  );
  select.value = String(value);
}

async function init() {
  fillSelect(ui.threshold, THRESHOLDS, prefs.threshold);
  fillSelect(ui.sort, Object.entries(SORTS), prefs.sort);
  ui.handle.value = localStorage.getItem(HANDLE_KEY) || '';
  try {
    const session = (await finishLogin()) || loadSession();
    if (session) {
      await loadSignedIn(session);
    } else if (state.owner && !state.session) {
      const parsed = parseHandle(localStorage.getItem(HANDLE_KEY) || '');
      await loadReadOnly(parsed.username, parsed.domain);
    } else {
      showStart();
    }
  } catch (err) {
    state.session = null;
    showStart(friendly(err));
  }
}

init();
