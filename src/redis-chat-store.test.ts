import { describe, expect, it } from 'vitest';
import { MESSAGE_RETENTION_MS } from './chat-store-types';
import { RedisChatStore, type RedisChatClient, type RedisSortedSetMember } from './redis-chat-store';
import type { SessionClaim, SessionClaimResult } from './redis-claim-session';
import { MAX_ACTIVE_PARTICIPANTS, SESSION_TTL_MS } from './chat-store-types';

describe('RedisChatStore', () => {
  it('keeps messages available across store instances', async () => {
    let currentTime = 1_000;
    const redis = new FakeRedisClient(() => currentTime);
    const firstStore = new RedisChatStore(redis, '8624', () => currentTime);
    const secondStore = new RedisChatStore(redis, '8624', () => currentTime);

    const join = await firstStore.join('민수');
    expect(join.ok).toBe(true);
    if (!join.ok) {
      return;
    }

    expect(
      await firstStore.sendMessage({
        sessionId: join.sessionId,
        content: '질문 있습니다',
      }),
    ).toEqual({ ok: true });

    currentTime += 500;

    expect((await secondStore.snapshot()).messages).toMatchObject([
      {
        nickname: '민수',
        content: '질문 있습니다',
      },
    ]);
  });

  it('reserves the admin nickname for admin messages', async () => {
    const store = new RedisChatStore(new FakeRedisClient(() => 1_000));

    expect(await store.join('관리자')).toEqual({
      ok: false,
      error: '사용할 수 없는 이름입니다.',
    });
  });

  it('lets an admin reset participant nicknames without clearing messages', async () => {
    const redis = new FakeRedisClient(() => 1_000);
    const store = new RedisChatStore(redis);
    const firstJoin = await store.join('민수');
    expect(firstJoin.ok).toBe(true);
    if (!firstJoin.ok) {
      return;
    }

    expect(
      await store.sendMessage({ sessionId: firstJoin.sessionId, content: '질문 있습니다' }),
    ).toEqual({ ok: true });

    const login = await store.adminLogin('8624');
    expect(login.ok).toBe(true);
    if (!login.ok) {
      return;
    }

    expect(await store.resetNicknames(login.adminToken)).toEqual({ ok: true });
    expect((await store.snapshot()).messages).toHaveLength(1);
    expect((await store.join('민수')).ok).toBe(true);
    expect(
      (await store.sendMessage({ sessionId: firstJoin.sessionId, content: '이전 세션' })).ok,
    ).toBe(false);
  });

  it('lets an admin send messages from the admin panel', async () => {
    const store = new RedisChatStore(new FakeRedisClient(() => 1_000));
    const login = await store.adminLogin('8624');
    expect(login.ok).toBe(true);
    if (!login.ok) {
      return;
    }

    expect(await store.sendAdminMessage(login.adminToken, '관리자 안내입니다')).toEqual({
      ok: true,
    });
    expect((await store.snapshot()).messages).toMatchObject([
      {
        nickname: '관리자',
        content: '관리자 안내입니다',
        color: '#111827',
      },
    ]);
  });

  it('shares busy chat history and its pinned notice after an hour', async () => {
    let currentTime = 1_000;
    const redis = new FakeRedisClient(() => currentTime);
    const store = new RedisChatStore(redis, '8624', () => currentTime);
    const participant = await store.join('student');
    const admin = await store.adminLogin('8624');
    if (!participant.ok || !admin.ok) throw new Error('Test setup failed');

    expect(await store.sendAdminMessage(admin.adminToken, 'Pinned announcement')).toEqual({ ok: true });
    const notice = (await store.snapshot()).messages[0];
    expect(await store.pinNotice(admin.adminToken, notice.id)).toEqual({ ok: true });
    for (let index = 0; index < 2_001; index += 1) {
      const result = index % 2 === 0
        ? await store.sendMessage({ sessionId: participant.sessionId, content: `Message ${index}` })
        : await store.sendAdminMessage(admin.adminToken, `Message ${index}`);
      expect(result).toEqual({ ok: true });
    }

    currentTime += 60 * 60 * 1000;
    const secondStore = new RedisChatStore(redis, '8624', () => currentTime);
    const snapshot = await secondStore.snapshot();
    expect(snapshot.messages).toHaveLength(2_002);
    expect(snapshot.messages).toContainEqual(notice);
    expect(snapshot.pinnedNotice).toEqual(notice);

    currentTime += 30 * 60 * 1000 + 1;
    expect((await secondStore.snapshot()).messages).toEqual([]);
    expect((await secondStore.snapshot()).pinnedNotice).toBeNull();
  });

  it('removes chat history after ninety minutes', async () => {
    let currentTime = 1_000;
    const store = new RedisChatStore(new FakeRedisClient(() => currentTime), '8624', () => currentTime);

    const join = await store.join('시간확인');
    expect(join.ok).toBe(true);
    if (!join.ok) {
      return;
    }

    expect(
      await store.sendMessage({
        sessionId: join.sessionId,
        content: '90분 보존 메시지',
      }),
    ).toEqual({ ok: true });

    currentTime += MESSAGE_RETENTION_MS;
    expect((await store.snapshot()).messages).toHaveLength(1);

    currentTime += 1;
    expect((await store.snapshot()).messages).toEqual([]);
  });
});

class FakeRedisClient implements RedisChatClient {
  private readonly strings = new Map<string, StoredString>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly sortedSets = new Map<string, Map<string, number>>();

  constructor(private readonly now: () => number) {}

  async claimSession(claim: SessionClaim): Promise<SessionClaimResult> {
    const sessions = this.getSortedSet(claim.sessionsKey);
    const currentKey = `${claim.sessionKeyPrefix}${claim.session.id}`;
    const current = this.strings.get(currentKey);
    if (claim.mustExist && (!current || (current.expiresAt !== null && current.expiresAt <= this.now()))) {
      return 'expired';
    }
    const active = [...sessions.keys()].flatMap((id) => {
      const stored = this.strings.get(`${claim.sessionKeyPrefix}${id}`);
      return stored && (stored.expiresAt === null || stored.expiresAt > this.now())
        ? [JSON.parse(stored.value)] : [];
    });
    if (active.some((s) => s.id !== claim.session.id && s.nickname.toLowerCase() === claim.session.nickname.toLowerCase())) {
      return 'duplicate';
    }
    if (!claim.mustExist && active.length >= MAX_ACTIVE_PARTICIPANTS) return 'full';
    this.strings.set(currentKey, {
      value: JSON.stringify(claim.session), expiresAt: this.now() + SESSION_TTL_MS,
    });
    sessions.set(claim.session.id, claim.session.lastSeen);
    const version = Number(this.strings.get(claim.versionKey)?.value ?? '0');
    this.strings.set(claim.versionKey, { value: String(version + 1), expiresAt: null });
    return 'ok';
  }

  async get(key: string): Promise<string | null> {
    const stored = this.strings.get(key);
    if (!stored) {
      return null;
    }
    if (stored.expiresAt !== null && this.now() > stored.expiresAt) {
      this.strings.delete(key);
      return null;
    }
    return stored.value;
  }

  async set(key: string, value: string, options?: { readonly ex?: number }): Promise<void> {
    this.strings.set(key, {
      value,
      expiresAt: options?.ex ? this.now() + options.ex * 1000 : null,
    });
  }

  async del(...keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      this.strings.delete(key);
      this.hashes.delete(key);
      this.sortedSets.delete(key);
    }
  }

  async incr(key: string): Promise<number> {
    const current = Number((await this.get(key)) ?? '0') + 1;
    await this.set(key, String(current));
    return current;
  }

  async zadd(key: string, member: RedisSortedSetMember): Promise<void> {
    const sortedSet = this.getSortedSet(key);
    sortedSet.set(member.member, member.score);
  }

  async zrange(key: string, start: number, stop: number): Promise<readonly string[]> {
    const sorted = [...this.getSortedSet(key).entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([member]) => member);
    const normalizedStop = stop < 0 ? sorted.length + stop : stop;
    return sorted.slice(start, normalizedStop + 1);
  }

  async zrem(key: string, ...members: readonly string[]): Promise<void> {
    const sortedSet = this.getSortedSet(key);
    for (const member of members) {
      sortedSet.delete(member);
    }
  }

  async zremrangebyscore(key: string, min: number, max: number): Promise<void> {
    const sortedSet = this.getSortedSet(key);
    for (const [member, score] of sortedSet) {
      if (score >= min && score <= max) {
        sortedSet.delete(member);
      }
    }
  }

  async zcard(key: string): Promise<number> {
    return this.getSortedSet(key).size;
  }

  async zremrangebyrank(key: string, start: number, stop: number): Promise<void> {
    const members = await this.zrange(key, start, stop);
    for (const member of members) {
      this.getSortedSet(key).delete(member);
    }
  }

  async hgetall(key: string): Promise<Record<string, string> | null> {
    const hash = this.hashes.get(key);
    return hash ? Object.fromEntries(hash.entries()) : null;
  }

  async hset(key: string, values: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(values)) {
      hash.set(field, value);
    }
    this.hashes.set(key, hash);
  }

  private getSortedSet(key: string): Map<string, number> {
    const existing = this.sortedSets.get(key);
    if (existing) {
      return existing;
    }
    const sortedSet = new Map<string, number>();
    this.sortedSets.set(key, sortedSet);
    return sortedSet;
  }
}

type StoredString = {
  readonly value: string;
  readonly expiresAt: number | null;
};
