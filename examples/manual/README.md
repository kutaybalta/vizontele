# Manual harness (`examples/manual`)

A plain two-tab HTML harness for manually testing the library. **Not published.**

## Serve

Build the library, then serve the **repo root** over `localhost` (a secure
context is required for `getUserMedia` / `captureStream`):

```sh
npm run build
npx serve .          # or: python3 -m http.server 8000
```

Open `http://localhost:8000/examples/manual/` in a normal tab (host) and an
incognito tab (guest), then copy the invite link into the guest tab.

## Signaling server

By default the harness uses the PeerJS cloud (`0.peerjs.com`). If that
WebSocket is blocked on your network, run a local server and point the page at
it with the `server` query param:

```sh
npm install -g peer
peerjs --port 9000 --path /
```

```
http://localhost:8000/examples/manual/?server=localhost:9000
```

(The `server` value is `host:port`; `path` defaults to `/`.)

## Two peers

- Host tab → copy the invite link → paste it into the guest tab (the `#id:secret`
  hash drives `join()`).
- A recoverable error (`signaling-error` / `peer-unavailable`) shows a **Retry**
  button — the instance is already back in `idle`, so it just re-runs
  `host()`/`join()`.
- Two `localhost` tabs always connect directly, so they never exercise NAT. For
  real NAT/STUN, expose the harness with
  `cloudflared tunnel --url http://localhost:<port>` and open the HTTPS URL on a
  phone.

## What it exercises

- Host: pick a video + subtitles, play/pause/seek, set quality, voice + mute, chat.
- Guest: auto-joins from the hash, receives the movie (`video`) and voice
  (`audio`) streams, chats back.
- `state`, system rows (`joined` / `left` / `room-full`), and errors are shown
  on screen.
