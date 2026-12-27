# Vizontele

Serverless, purely static P2P watch party library (WebRTC via PeerJS).

Headless API: a host streams a local video file with burned-in `.srt`/`.vtt`
subtitles over an adaptive binary relay tree (up to 6 guests), with host-mixed
bidirectional voice (including per-guest volume control) and real-time chat.
No backend, no API keys, no UI.

## Install

```sh
npm install vizontele
```

## Usage

```ts
import { createWatchParty } from 'vizontele';

const party = createWatchParty(); // optional: { maxGuests, iceServers, peerServer, defaultQuality, debug }

party.on('stream', ({ kind, stream }) => {
  // Attach to your own <video> / <audio> element.
  // Tip: on the host, mute the preview <video> (the offscreen decoder plays audio).
});
party.on('chat', (msg) => console.log(msg.from, msg.text));
party.on('remoteMuted', (muted) => console.log('peer muted:', muted));
party.on('topology', (snapshot) => console.log('guests:', snapshot.guestCount));
party.on('error', (err) => console.error(err.code, err.message));

// Host
const invite = await party.host();
const shareUrl = invite.toUrl(location.href);
await party.loadVideo(videoFile);
await party.loadSubtitles(srtOrVttFile);
party.play();

// Guest
await party.join(location.hash);
await party.enableVoice();
party.sendChat('hello');
```

## Develop

```sh
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit
npm run build     # emit dist/ + declarations
```

## License

[MPL-2.0](./LICENSE)
