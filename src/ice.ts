/**
 * ICE server defaults and parallel STUN availability probing.
 */

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.stunprotocol.org:3478' }),
]);

const STUN_PROBE_TIMEOUT_MS = 1500;
const TURN_URL_RE = /^turns?:/i;

function isTurnServer(server: RTCIceServer): boolean {
  const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
  return urls.some((u) => TURN_URL_RE.test(u));
}

function probeStunServer(
  server: RTCIceServer,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let pc: RTCPeerConnection | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (pc) {
        pc.onicecandidate = null;
        try {
          pc.close();
        } catch {
          // ignore
        }
      }
      resolve(ok);
    };

    const onAbort = () => done(false);
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => done(false), timeoutMs);

    try {
      const conn = new RTCPeerConnection({ iceServers: [server] });
      pc = conn;
      conn.onicecandidate = (e) => {
        if (!e.candidate || e.candidate.candidate === '') {
          done(false);
        } else if (
          e.candidate.type === 'srflx' ||
          (typeof e.candidate.candidate === 'string' &&
            e.candidate.candidate.includes(' typ srflx'))
        ) {
          done(true);
        }
      };
      conn.createDataChannel('probe');
      conn
        .createOffer()
        .then((offer) => (settled ? undefined : conn.setLocalDescription(offer)))
        .catch(() => done(false));
    } catch {
      done(false);
    }
  });
}

/**
 * Race STUN servers in parallel and pick the first to return a `srflx`
 * candidate, aborting the rest; keep TURN entries untouched. Falls back to the
 * full list if none answer (e.g. LAN-only).
 */
export async function resolveIceServers(
  servers: readonly RTCIceServer[],
  timeoutMs = STUN_PROBE_TIMEOUT_MS,
): Promise<RTCIceServer[]> {
  if (servers.length === 0 || typeof RTCPeerConnection === 'undefined') return [...servers];

  const turn: RTCIceServer[] = [];
  const stun: RTCIceServer[] = [];
  for (const server of servers) {
    if (isTurnServer(server)) {
      turn.push(server);
    } else {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      for (const url of urls) stun.push({ ...server, urls: url });
    }
  }
  if (stun.length === 0) return [...servers];

  const ac = new AbortController();
  const winner = await new Promise<RTCIceServer | null>((resolve) => {
    let pending = stun.length;
    for (const candidate of stun) {
      probeStunServer(candidate, timeoutMs, ac.signal).then((ok) => {
        if (ok) {
          ac.abort();
          resolve(candidate);
        } else if (--pending === 0) {
          resolve(null);
        }
      });
    }
  });
  return winner ? [...turn, winner] : [...servers];
}
