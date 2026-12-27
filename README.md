# Vizontele

Headless, serverless P2P watch party library for the browser, built on WebRTC via PeerJS.

A host streams a local video file or live `MediaStream` (such as screen share) to up to 6 guests with burned-in `.srt`/`.vtt` subtitles, host-mixed voice chat, and text chat. No backend, no API keys, and no UI framework required.

See [`package.json`](./package.json) or [GitHub Releases](https://github.com/kutaybalta/vizontele/releases) for the current version.

## Install

```sh
npm install vizontele
```

Vizontele ships as an ES module with TypeScript declarations and requires a browser runtime (SSR-safe on import; WebRTC APIs run only in the browser).

> [!NOTE]
> `getUserMedia` and `captureStream` require a secure context (`https://` or `http://localhost`).

## Usage

### Host

```ts
import { createWatchParty } from 'vizontele';

const party = createWatchParty({ maxGuests: 6, defaultQuality: 'high' });

party.on('stream', ({ kind, stream }) => {
  // Attach video or voice stream to your <video> / <audio> elements.
  // Mute the host's preview <video> element; the internal decoder plays audio.
});
party.on('chat', (msg) => console.log(msg.senderLabel, msg.text));
party.on('topology', (snap) => console.log('guests:', snap.guestCount));
party.on('error', (err) => console.error(err.code, err.message));

const invite = await party.host();
const shareUrl = invite.toUrl(location.href); // appends #<peerId>:<secret>

await party.loadVideo(videoFile); // also accepts a MediaStream or null to clear
await party.loadSubtitles(srtOrVttFile);
party.play();

await party.enableVoice();
party.setGuestVolume(guestPeerId, 0.8); // 0..2
```

### Guest

```ts
import { createWatchParty } from 'vizontele';

const party = createWatchParty();

party.on('stream', ({ kind, stream }) => {
  // Attach incoming video or mixed voice stream to <video> / <audio>.
});
party.on('playback', (pb) => console.log(pb.playing, pb.currentTimeMs));
party.on('remoteMuted', (muted) => console.log('peer muted:', muted));

await party.join(location.hash); // accepts "#id:secret", a full URL, or { id, secret }
await party.enableVoice();
party.sendChat('hello');
```

Call `party.destroy()` when leaving the room to stop media tracks, close peer connections, and clear host session state.

## Configuration

Pass an optional `WatchPartyOptions` object to `createWatchParty(options)`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxGuests` | `number` | `6` | Max simultaneous guests (`1` to `6`). Throws `RangeError` outside this range. |
| `defaultQuality` | `'low' \| 'medium' \| 'high'` | `'high'` | Initial video bitrate cap: `low` (2 Mbps), `medium` (5 Mbps), `high` (8 Mbps). |
| `iceServers` | `RTCIceServer[]` | `DEFAULT_ICE_SERVERS` | Replaces built-in STUN servers. Spread `DEFAULT_ICE_SERVERS` to keep fallbacks. STUN entries are probed in parallel; TURN entries pass through untouched. |
| `peerServer` | `{ host?, port?, path?, key? }` | `0.peerjs.com` | Custom PeerJS signaling server config. |
| `debug` | `boolean` | `false` | Enables PeerJS debug logging. Never logs secrets or host records. |

## API Overview

### Exports

- `createWatchParty(options?)` — creates an independent `WatchParty` instance.
- `DEFAULT_ICE_SERVERS` — built-in STUN fallback list.
- `MAX_SUPPORTED_GUESTS` — `6`.
- `PROTOCOL_VERSION` — `2`.
- TypeScript types: `WatchParty`, `WatchPartyOptions`, `Invite`, `JoinInvite`, `State`, `Quality`, `StreamInfo`, `PlaybackState`, `ConnectionStats`, `ChatMessage`, `SystemMessage`, `Message`, `TopologySnapshot`, `ErrorCode`, `ErrorInfo`.

### Methods

| Group | Methods |
| :--- | :--- |
| **Lifecycle** | `host()`, `join(invite)`, `kick(peerId?)`, `destroy()` |
| **Media (host)** | `loadVideo(file \| stream \| null)`, `loadSubtitles(file)`, `clearSubtitles()`, `setSubtitleOffset(ms)`, `play()`, `pause()`, `seek(ms)`, `setPlaybackRate(rate)` (`0.25`–`4`) |
| **Voice** | `enableVoice()`, `disableVoice()`, `setMuted(muted)`, `setGuestVolume(peerId, volume)` (`0`–`2`, host) |
| **Chat** | `sendChat(text)` (max 2,000 chars; keeps last 500 messages) |
| **Diagnostics** | `setQuality(quality)` (host), `getStats(peerId?)` |
| **Events** | `on(event, handler)` — returns an unsubscribe function |

### Read-only Properties

`state`, `invite`, `peerId`, `messages`, `remoteMuted`, `topology`, `duration`, `currentTime`.

### Events

| Event | Payload | When it fires |
| :--- | :--- | :--- |
| `state` | `State` | Lifecycle transitions (`idle`, `connecting`, `connected`, `live`, `reconnecting`, `ended`, `failed`). |
| `stream` | `StreamInfo` | Video (`MediaStream \| null`) or voice (`MediaStream`) attaches or stops. |
| `chat` | `ChatMessage` | Host-sequenced chat message arrives. |
| `system` | `SystemMessage` | Room events (`joined`, `left`, `room-full`). |
| `playback` | `PlaybackState` | Host plays, pauses, seeks, or changes playback rate. |
| `remoteMuted` | `boolean` | Remote peer mutes or unmutes their mic. |
| `topology` | `TopologySnapshot` | Video relay tree epoch or guest count changes. |
| `error` | `ErrorInfo` | Recoverable or terminal error (`code`, `message`, `recoverable`). |

## How It Works

- **Control and voice** run in a host-rooted star. The host mixes audio with WebAudio mix-minus so guests never hear their own echo and do not need guest-to-guest NAT traversal to talk.
- **Video** runs over a host-planned adaptive binary relay tree (max depth 2, fan-out <= 2 per node, up to 2 Tier-1 relays and 4 Tier-2 leaves). Each guest runs a bounded 1 s upload probe on join, and the host reparents stalled edges automatically.
- **Subtitles** (`.srt` and `.vtt`) are parsed client-side and burned onto an offscreen canvas at 30 fps before streaming.
- **Invites** use a 128-bit random secret in the URL fragment (`#<peerId>:<secret>`), which browsers do not send to HTTP servers.

## Project Layout

```text
src/               TypeScript source (public entry: src/index.ts, types: src/types.ts)
test/              Vitest unit and fuzz test suites
examples/manual/   Plain HTML two-tab manual test harness (see examples/manual/README.md)
.github/workflows/ CI checks and Trusted Publishing workflow for npm
```

## Development

```sh
npm install
npm test          # run Vitest suite
npm run typecheck # tsc --noEmit
npm run build     # emit dist/ JS and .d.ts files
```

To test in a real browser, run `npm run build` and follow [`examples/manual/README.md`](./examples/manual/README.md).

## License

Licensed under the [Mozilla Public License 2.0](./LICENSE).
