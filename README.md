<!--
  Copyright 2026 Thomas Steiner
  SPDX-License-Identifier: Apache-2.0
-->

# Deadwood

Find the dormant, moved, and vanished Mastodon accounts you follow, and unfollow
them in bulk.

**Try it: https://tomayac.github.io/deadwood/**

## Features

- **Dormant:** accounts without a post in a period you pick, from one month to
  two years. Sort by last post, follow order, name, server, or post count.
- **Never posted:** accounts with no posts at all.
- **Moved:** accounts that point to a new account, with a button to follow the
  new one.
- **Server down:** Deadwood contacts every server directly and flags the ones
  that no longer respond.
- **Account gone:** accounts their own server reports as deleted or suspended.
- **Out of sync:** accounts that post on their own server while your server
  stopped receiving their posts, a sign of a broken follow.
- **Keep:** mark accounts to keep, and they stay out of the Deadwood lists.
- **Backup:** before unfollowing, Deadwood downloads a CSV in Mastodon's
  following-list import format, so you can undo it under Preferences → Import
  and export.

You can also look at anyone's public follows without signing in. Unfollowing
requires signing in.

## Details

Deadwood is a static page in vanilla JavaScript with no build step and no
backend. Signing in uses OAuth with PKCE against your own server, which works
with Mastodon and servers that implement the Mastodon API. Deadwood registers
itself as an app on your server and asks for the `read:accounts`,
`read:follows`, and `write:follows` scopes. The token stays in your browser's
`localStorage`, and signing out revokes it.

Your home server's `last_status_at` only reflects posts it received. To get the
real date, Deadwood asks each account's own server via
`/api/v1/accounts/lookup`. To tell whether a server is alive, it requests its
NodeInfo, and falls back to an opaque `no-cors` request, which only fails on
network-level errors such as DNS failures, refused connections, or TLS errors. A
server only counts as down when your home server has also not seen a post from
the account in the last month, since ad blockers and firewalls can make a live
server look unreachable from the browser.

## Development

Serve the folder over HTTP, for example with:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/`.

## License

Apache 2.0. See [LICENSE](LICENSE).
