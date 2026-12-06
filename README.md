# Watch Party

Serverless, two-user, purely static P2P watch party library (WebRTC via PeerJS).

Headless API: the host streams a local video file with burned-in `.srt`/`.vtt`
subtitles and bidirectional voice, plus real-time chat with a single guest.
No backend, no API keys, no UI.

## Usage

```ts
import { createWatchParty } from 'watch-party';

const party = createWatchParty(); // optional: { iceServers, peerServer, defaultQuality, debug }

party.on('stream', ({ kind, stream }) => {
  // Attach to your own <video> / <audio> element.
  // Tip: on the host, mute the preview <video> (the offscreen decoder plays audio).
});
party.on('chat', (msg) => console.log(msg.from, msg.text));
party.on('remoteMuted', (muted) => console.log('peer muted:', muted));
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

MIT
