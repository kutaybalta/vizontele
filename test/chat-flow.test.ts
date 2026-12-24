import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { WatchParty, WatchPartyOptions } from '../src/types.js';

vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));

const SECRET = 'ab'.repeat(16);

interface FakeConn {
  peer: string;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakePeer {
  id: string;
  destroy: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

function makeConn(peerId: string): FakeConn {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    send: vi.fn(),
    close: vi.fn(),
    on(event, cb) {
      (handlers[event] ??= []).push(cb);
    },
    emit(event, arg) {
      (handlers[event] ?? []).forEach((cb) => cb(arg));
    },
  };
}

function makePeer(id: string): FakePeer {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    id,
    destroy: vi.fn(),
    connect: vi.fn(() => makeConn(id)),
    on(event, cb) {
      (handlers[event] ??= []).push(cb);
      if (event === 'open') cb();
    },
    emit(event, arg) {
      (handlers[event] ?? []).forEach((cb) => cb(arg));
    },
  };
}

let createWatchParty: (options?: WatchPartyOptions) => WatchParty;
let createPeerMock: Mock;

beforeEach(async () => {
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  createPeerMock.mockReset();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function connectedGuest(): Promise<{ party: WatchParty; conn: FakeConn }> {
  const conn = makeConn('host-id');
  const guestPeer = makePeer('guest-id');
  guestPeer.connect.mockReturnValue(conn);
  createPeerMock.mockResolvedValue(guestPeer);
  const party = createWatchParty();
  const pending = party.join(`#host-id:${SECRET}`);
  await flush();
  conn.emit('open');
  conn.emit('data', { type: 'hello', role: 'host', version: 2 });
  await pending;
  return { party, conn };
}

async function connectedHost(): Promise<{ party: WatchParty; conn: FakeConn; invite: { secret: string } }> {
  const hostPeer = makePeer('host-id');
  createPeerMock.mockResolvedValue(hostPeer);
  const party = createWatchParty();
  const invite = await party.host();
  const conn = makeConn('guest-id');
  hostPeer.emit('connection', conn);
  conn.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });
  return { party, conn, invite };
}

describe('Phase 2 — chat + system messages', () => {
  it('sendChat() before connection emits not-connected and does not append', () => {
    const party = createWatchParty();
    const errors: unknown[] = [];
    party.on('error', (e) => errors.push(e));

    party.sendChat('hi');
    expect(errors).toEqual([expect.objectContaining({ code: 'not-connected', recoverable: true })]);
    expect(party.messages).toEqual([]);
  });

  it('sendChat() when connected sends on wire (guest) and appends/emits on host broadcast', async () => {
    const { party, conn } = await connectedGuest();
    const chats: unknown[] = [];
    party.on('chat', (m) => chats.push(m));

    party.sendChat('hello');
    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat', text: 'hello' }));
    // Guest awaits Host-sequenced broadcast for canonical total order
    expect(party.messages).toHaveLength(1); // 'joined' only so far
    conn.emit('data', {
      type: 'chat',
      id: 'c1',
      from: 'guest',
      fromPeerId: 'guest-id',
      senderLabel: 'Guest 1',
      text: 'hello',
      ts: 123,
    });
    expect(party.messages).toHaveLength(2);
    expect(chats).toEqual([expect.objectContaining({ kind: 'chat', from: 'guest', text: 'hello' })]);

    const host = await connectedHost();
    const hostChats: unknown[] = [];
    host.party.on('chat', (m) => hostChats.push(m));
    host.party.sendChat('hi from host');
    expect(hostChats).toEqual([expect.objectContaining({ kind: 'chat', from: 'host', text: 'hi from host' })]);
    expect(host.conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat', text: 'hi from host' }));
  });

  it('receiving a chat message appends and emits chat', async () => {
    const { party, conn } = await connectedHost();
    const chats: unknown[] = [];
    party.on('chat', (m) => chats.push(m));

    conn.emit('data', { type: 'chat', id: 'm1', from: 'guest', text: 'hi', ts: 123 });
    expect(chats).toEqual([expect.objectContaining({ kind: 'chat', id: 'm1', from: 'guest', text: 'hi' })]);
    expect(party.messages.filter((m) => m.kind === 'chat')).toHaveLength(1);
  });

  it('truncates a chat message to 2000 characters on receipt', async () => {
    const { party, conn } = await connectedHost();
    conn.emit('data', { type: 'chat', id: 'm1', from: 'guest', text: 'x'.repeat(2001), ts: 123 });

    const chat = party.messages.find((m) => m.kind === 'chat');
    expect(chat?.text).toHaveLength(2000);
  });

  it('emits a single joined system message per side', async () => {
    const { party } = await connectedGuest();
    const joined = party.messages.filter((m) => m.kind === 'system' && m.event === 'joined');
    expect(joined).toHaveLength(1);
  });

  it('stores chat text literally (XSS-safe, no execution)', async () => {
    const { party } = await connectedHost();
    party.sendChat('<script>alert(1)</script>');
    const chat = party.messages.find((m) => m.kind === 'chat');
    expect(chat?.text).toBe('<script>alert(1)</script>');
  });

  it('binds received chat.from to the remote peer role (ignores spoofed from)', async () => {
    const { party, conn } = await connectedHost();
    const before = party.messages;
    conn.emit('data', { type: 'chat', id: 'spoof', from: 'host', text: 'im host', ts: 123 });
    expect(party.messages).not.toBe(before);
    const chat = party.messages.find((m) => m.kind === 'chat');
    expect(chat?.from).toBe('guest');
  });
});
