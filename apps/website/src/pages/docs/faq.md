---
layout: ../../layouts/Docs.astro
title: FAQ
description: Common questions about Tessera.
---

## Is Tessera free?

Yes. Tessera is open source under the Apache-2.0 licence. Everything is free on databases on your own
computer, and on remote databases reading and editing data is free. A one-time licence adds the advanced
features for remote databases, such as creating tables, schema compare and ER diagrams. See
[Pricing](/pricing).

## I lost my licence key

The key was emailed to the address you bought it with. If you can't find that email, enter the address on
the [lost key page](/lost-key) and the key is sent to it again. Your licence never expires and works on all
your computers, so you can use the same key again.

## Where are my passwords kept?

In your operating system's own secure storage: the Keychain on macOS, Windows' data protection (DPAPI) on
Windows, and the Secret Service (GNOME Keyring or KWallet) on Linux. They are never written to a plain-text
file. On Linux without a keyring, Tessera can't save passwords and asks for them each time you connect.

## Does Tessera send my data anywhere?

No. Tessera connects straight from your computer to your databases. The only other address it contacts is
GitHub, to check for updates.

## How do updates work?

Tessera checks GitHub for a newer version shortly after it starts, and every six hours after that. If there is one, it downloads it in the
background and installs it the next time you quit the app. You can also choose **Check for Updates…** from
the menu (the Tessera menu on macOS, the Help menu elsewhere).

## Why does my system warn me when I install it?

The installers aren't code-signed yet. Signing is planned; until then, follow the steps in
[Getting started](/docs/getting-started) to open it the first time.

## A connection fails. What should I check?

- Use **Test connection** in the connection's settings: the message says whether the server couldn't be
  reached, the login was refused, or something else went wrong.
- Check the host and port can be reached from your computer: a firewall, VPN or private network often
  stands in the way. For databases behind a bastion host, use an [SSH tunnel](/docs/connecting#through-an-ssh-tunnel).
- If the server requires encryption, set the SSL, TLS or Encryption field to one of the *On* or *Required*
  choices.

## Can I stop a query that takes too long?

Yes. **Cancel** in the query editor stops it on the server where the engine allows that, and always stops
waiting for it.

## Something isn't working, or I'd like a feature

[Open an issue on GitHub](https://github.com/tessera-code/tessera/issues). Include your Tessera version
(shown under **New connection** on the start screen), your operating system and the database engine.
