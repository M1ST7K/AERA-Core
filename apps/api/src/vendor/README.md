# Vendored files

`telegram-web-app.js` — the Telegram Mini App SDK, downloaded unchanged from
<https://telegram.org/js/telegram-web-app.js?64> on 2026-10-08 (sha256 in the commit that added it).

It is served from our own origin at `/v1/telegram/sdk.js` because telegram.org is often
unreachable from Russian networks: the Telegram app itself works through its own transport, but
the Mini App WebView loads scripts directly, and a failed SDK load made the app think it was
opened outside Telegram. Refresh it by downloading the same URL again; keep it byte-for-byte.
