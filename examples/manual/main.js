import { createWatchParty } from '../../dist/index.js';

const $ = (id) => document.getElementById(id);
const stateEl = $('state');
const waitingEl = $('waiting');
const errorEl = $('error');
const retryBtn = $('retryBtn');
const hostControls = $('hostControls');
const stage = $('stage');
const chatList = $('chat');
const chatInput = $('chatInput');
const chatSend = $('chatSend');

const isGuest = location.hash.length > 0;

// ── options: ?server=host:port switches to a self-hosted PeerJS server ───
const serverParam = new URLSearchParams(location.search).get('server');
const options = { debug: true };
if (serverParam) {
  const [host, port = '9000'] = serverParam.split(':');
  options.peerServer = { host, port: Number(port) || 9000, path: '/' };
  $('serverInfo').textContent = `signaling: ws://${host}:${options.peerServer.port}`;
} else {
  $('serverInfo').textContent = 'signaling: 0.peerjs.com (PeerJS cloud)';
}

const party = createWatchParty(options);
window.__party = party; // debug: expose for the test driver
let muted = false;

function showError(e) {
  errorEl.textContent = `${e?.code ?? 'error'}: ${e?.message ?? e}`;
}

// ── events ────────────────────────────────────────────────────────────────

party.on('state', (s) => {
  stateEl.textContent = `state: ${s}`;
  chatSend.disabled = s !== 'connected' && s !== 'live';
  waitingEl.hidden = !(isGuest && s === 'connecting');
  if (s === 'connecting') { retryBtn.hidden = true; errorEl.textContent = ''; }
});

party.on('stream', ({ kind, stream }) => {
  let el = stage.querySelector(`[data-kind="${kind}"]`);
  if (!el) {
    el = document.createElement(kind === 'video' ? 'video' : 'audio');
    el.dataset.kind = kind;
    el.autoplay = true;
    el.controls = true;
    el.muted = kind === 'video'; // video starts muted for autoplay; voice must be audible
    stage.append(el);
  }
  el.srcObject = stream;
  el.play().catch(() => {});
  el.onclick = () => { el.muted = false; };
});

party.on('chat', (m) => renderChat(`${m.from}: ${m.text}`));
party.on('system', (m) => renderSystem(m.event));
party.on('error', showError); // operational errors (no retry)

function renderChat(text) {
  const li = document.createElement('li');
  li.textContent = text; // XSS-safe
  chatList.append(li);
  chatList.scrollTop = chatList.scrollHeight;
}

function renderSystem(event) {
  const li = document.createElement('li');
  li.className = 'system';
  li.textContent = `— ${event} —`;
  chatList.append(li);
}

// ── lifecycle: host() / join(), with a retry on recoverable failures ──────

function start() {
  if (isGuest) {
    party.join(location.hash).catch(handleLifecycleError);
  } else {
    party.host()
      .then((invite) => {
        const url = invite.toUrl(location.href);
        $('inviteLink').href = url;
        $('inviteLink').textContent = url;
        hostControls.hidden = false;
      })
      .catch(handleLifecycleError);
  }
}

function handleLifecycleError(e) {
  showError(e);
  // Recoverable failures leave the instance in `idle`, so it can be retried.
  if (e?.recoverable) retryBtn.hidden = false;
}

retryBtn.onclick = () => {
  retryBtn.hidden = true;
  errorEl.textContent = '';
  start();
};

// ── chat ───────────────────────────────────────────────────────────────────

chatSend.onclick = () => {
  party.sendChat(chatInput.value);
  chatInput.value = '';
};
chatInput.onkeydown = (e) => { if (e.key === 'Enter') chatSend.click(); };

// ── voice ──────────────────────────────────────────────────────────────────

$('voiceBtn').onclick = () => party.enableVoice().catch(showError);
$('muteBtn').onclick = () => {
  muted = !muted;
  party.setMuted(muted);
  $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
};

// ── host controls ──────────────────────────────────────────────────────────

$('copyBtn').onclick = () => navigator.clipboard.writeText($('inviteLink').textContent);

$('videoFile').onchange = () => {
  const file = $('videoFile').files[0];
  if (file) {
    party.loadVideo(file).then(() => { $('seek').max = party.duration || 0; }).catch(showError);
  }
};
$('subFile').onchange = () => {
  const file = $('subFile').files[0];
  if (file) party.loadSubtitles(file).catch(showError);
};
$('clearSubs').onclick = () => party.clearSubtitles();

$('playBtn').onclick = () => party.play();
$('pauseBtn').onclick = () => party.pause();
$('seek').oninput = () => party.seek(+$('seek').value);
$('quality').onchange = () => party.setQuality($('quality').value);

// Host-only time readout (poll the library's currentTime).
setInterval(() => {
  if (isGuest) return;
  const t = party.currentTime / 1000 || 0;
  const d = party.duration / 1000 || 0;
  $('seek').value = party.currentTime || 0;
  $('time').textContent = `${fmt(t)} / ${fmt(d)}`;
}, 500);

function fmt(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
}

start();
