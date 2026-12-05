import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatStore } from './chat-store';
import { FallbackChatStore } from './fallback-chat-store';
import type { ChatStoreApi } from './chat-store-api';

afterEach(() => vi.restoreAllMocks());

describe('Redis outage handling', () => {
  it('retries a failed read once and returns the shared room', async () => {
    const primary: ChatStoreApi = new ChatStore('admin');
    const joined = await primary.join('alice');
    if (!joined.ok) throw new Error('Join failed');
    await primary.sendMessage({ sessionId: joined.sessionId, content: 'hello' });
    const realSnapshot = primary.snapshot.bind(primary);
    const snapshot = vi
      .spyOn(primary, 'snapshot')
      .mockImplementationOnce(async () => { throw new Error('Redis timeout'); })
      .mockImplementation(realSnapshot);
    const store = new FallbackChatStore(primary);
    expect((await store.snapshot()).messages).toHaveLength(1);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('never answers with an empty temporary room while Redis is down', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const primary: ChatStoreApi = new ChatStore('admin');
    vi.spyOn(primary, 'snapshot').mockImplementation(async () => { throw new Error('Redis unavailable'); });
    const store = new FallbackChatStore(primary);
    await expect(store.snapshot()).rejects.toThrow('Redis unavailable');
    await expect(store.snapshot()).rejects.toThrow('Redis unavailable');
  });

  it('does not retry a failed write that may already have landed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const primary: ChatStoreApi = new ChatStore('admin');
    const join = vi.spyOn(primary, 'join').mockImplementation(async () => { throw new Error('Redis unavailable'); });
    const store = new FallbackChatStore(primary);
    await expect(store.join('alice')).rejects.toThrow('Redis unavailable');
    expect(join).toHaveBeenCalledTimes(1);
  });

  it('keeps authentication failures in the primary store', async () => {
    const store = new FallbackChatStore(new ChatStore('admin'));
    expect(await store.clearChat('forged')).toMatchObject({ ok: false, code: 'ADMIN_SESSION_EXPIRED' });
  });
});
