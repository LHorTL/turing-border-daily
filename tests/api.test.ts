import { describe, expect, it } from 'vitest';
import { createApiRouter } from '../src/server/routes/api';
import { generateDailyCase } from '../src/server/core/caseGenerator';
import { createDailyPost } from '../src/server/core/post';
import {
  pinnedCommentKey,
  type AppRuntime,
  type RedisSetOptions,
} from '../src/server/core/store';

interface SubmittedCommentRecord {
  id: string;
  parentId: string;
  text: string;
  runAs: 'USER' | 'APP';
  distinguished: boolean;
  stickied: boolean;
}

interface TestRuntimeOptions {
  fixedDateIso?: string;
  postId?: string | undefined;
  submitCommentDelayMs?: number;
  failAppComment?: boolean;
  failDistinguish?: boolean;
}

function createTestRuntime(options: TestRuntimeOptions | string = '2026-11-24T12:00:00Z') {
  const opts: TestRuntimeOptions =
    typeof options === 'string' ? { fixedDateIso: options } : options;
  const fixedDateIso = opts.fixedDateIso ?? '2026-11-24T12:00:00Z';
  const kv = new Map<string, string>();
  const kvExpiry = new Map<string, number>();
  const submittedComments: SubmittedCommentRecord[] = [];
  let activeUser = { userId: 't2_user_42', username: 'inspector_test' };
  let activePostId: string | undefined =
    'postId' in opts ? opts.postId : 't3_daily_post_1';

  const pruneIfExpired = (key: string) => {
    const exp = kvExpiry.get(key);
    if (exp !== undefined && Date.now() >= exp) {
      kv.delete(key);
      kvExpiry.delete(key);
    }
  };

  const runtime: AppRuntime = {
    redis: {
      // Strictly returns undefined on cold-start missing keys (Devvit Redis contract)
      async get(key: string) {
        pruneIfExpired(key);
        return kv.has(key) ? kv.get(key) : undefined;
      },
      async set(key: string, value: string, setOpts?: RedisSetOptions) {
        pruneIfExpired(key);
        if (setOpts?.nx && kv.has(key)) {
          return '';
        }
        if (setOpts?.xx && !kv.has(key)) {
          return '';
        }
        kv.set(key, String(value));
        if (setOpts?.expiration instanceof Date) {
          kvExpiry.set(key, setOpts.expiration.getTime());
        } else {
          kvExpiry.delete(key);
        }
        return 'OK';
      },
      async del(...keys: string[]) {
        for (const k of keys) {
          kv.delete(k);
          kvExpiry.delete(k);
        }
      },
      async incrBy(key: string, delta: number) {
        pruneIfExpired(key);
        const cur = kv.has(key) ? Number.parseInt(kv.get(key)!, 10) || 0 : 0;
        const next = cur + delta;
        kv.set(key, String(next));
        return next;
      },
    },
    reddit: {
      async getCurrentUsername() {
        return activeUser.username;
      },
      async submitComment(commentOpts) {
        const runAs = commentOpts.runAs ?? 'USER';
        if (opts.submitCommentDelayMs && runAs === 'APP') {
          await new Promise((resolve) => setTimeout(resolve, opts.submitCommentDelayMs));
        }
        if (opts.failAppComment && runAs === 'APP') {
          throw new Error('Simulated APP comment creation failure');
        }
        const id = `t1_comment_${submittedComments.length + 1}`;
        const record: SubmittedCommentRecord = {
          id,
          parentId: commentOpts.id,
          text: commentOpts.text,
          runAs,
          distinguished: false,
          stickied: false,
        };
        submittedComments.push(record);
        return {
          id,
          async distinguish(makeSticky = false) {
            if (opts.failDistinguish) {
              throw new Error('Simulated missing mod sticky permission');
            }
            record.distinguished = true;
            record.stickied = Boolean(makeSticky);
          },
        };
      },
      async submitCustomPost(postOpts) {
        return { id: `t3_post_${postOpts.title.length}` };
      },
    },
    getContext: () => ({
      postId: activePostId,
      subredditName: 'r/TuringBorderTest',
      userId: activeUser.userId,
      username: activeUser.username,
    }),
    now: () => new Date(fixedDateIso),
    pinnedLockWaitMs: 5,
  };

  return {
    app: createApiRouter(runtime),
    runtime,
    kv,
    submittedComments,
    setUser(userId: string, username: string) {
      activeUser = { userId, username };
    },
    setPostId(nextPostId: string | undefined) {
      activePostId = nextPostId;
    },
  };
}

describe('Devvit Hono API routes (cold start, Fog-of-War, idempotency, pinned replies, notes, rule signal)', () => {
  it('handles cold-start undefined Redis keys cleanly on /splash and /daily with zero spoilers', async () => {
    const { app } = createTestRuntime('2026-11-24T12:00:00Z');
    const secret = generateDailyCase('2026-11-24');

    const splashRes = await app.request('/splash');
    expect(splashRes.status).toBe(200);
    const splash = await splashRes.json();
    expect(splash.dateStr).toBe('2026-11-24');
    expect(splash.community.total).toBe(0);
    expect(splash.community.ruleDistribution).toBeUndefined();
    expect(splash.userStats.streak).toBe(0);
    expect(JSON.stringify(splash)).not.toContain(secret.trueId);

    const dailyRes = await app.request('/daily');
    expect(dailyRes.status).toBe(200);
    const daily = await dailyRes.json();
    expect(daily.isPractice).toBe(false);
    expect(daily.archiveDates.length).toBe(8); // Today + past 7 days
    expect(daily.session.probesLeft).toBe(4);
    expect(daily.session.solved).toBe(false);
    expect(daily.community.ruleDistribution).toBeUndefined();

    const rawDaily = JSON.stringify(daily);
    expect(rawDaily).not.toContain(secret.trueId);
    expect(rawDaily).not.toContain('"isSynth"');
    expect(rawDaily).not.toContain('"truthSummary"');
    expect(rawDaily).not.toContain('"ruleDistribution"');
  });

  it('enforces idempotent daily solve lock and lazy pinned-comment reply sharing', async () => {
    const { app, kv, submittedComments } = createTestRuntime('2026-11-24T12:00:00Z');
    const secret = generateDailyCase('2026-11-24');

    // Probe once and confirm zero spoiler leak on /probe
    const probeRes = await app.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', question: 'Explain your permit dates.' }),
    });
    expect(probeRes.status).toBe(200);
    const probeJson = await probeRes.json();
    expect(probeJson.session.probesLeft).toBe(3);
    expect(JSON.stringify(probeJson)).not.toContain(secret.trueId);
    expect(JSON.stringify(probeJson)).not.toContain('"isSynth"');

    // Submit verdict #1
    const correctDecision = secret.isSynth ? 'PURGE' : 'PASS';
    const v1Res = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: correctDecision }),
    });
    expect(v1Res.status).toBe(200);
    const v1 = await v1Res.json();
    expect(v1.alreadySolved).toBe(false);
    expect(v1.verdict.correct).toBe(true);
    expect(v1.verdict.xray.trueId).toBe(secret.trueId);
    expect(v1.community.total).toBe(1);
    expect(v1.userStats.streak).toBe(1);

    // Submit verdict #2 (attempt double vote with opposite decision!)
    const opposite = correctDecision === 'PURGE' ? 'PASS' : 'PURGE';
    const v2Res = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: opposite }),
    });
    expect(v2Res.status).toBe(200);
    const v2 = await v2Res.json();
    expect(v2.alreadySolved).toBe(true);
    expect(v2.verdict.decision).toBe(correctDecision);
    expect(v2.community.total).toBe(1); // Strictly NOT incremented!
    expect(v2.userStats.streak).toBe(1);

    // Share comment #1 on a legacy post with no cached pinned comment:
    // Lazily creates & stickies APP summary comment, caches ID, and posts USER receipt as reply!
    const s1Res = await app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24' }),
    });
    expect(s1Res.status).toBe(200);
    const s1 = await s1Res.json();
    expect(s1.shared).toBe(true);
    expect(s1.alreadyShared).toBe(false);
    expect(s1.repliedToPinned).toBe(true);
    expect(s1.pinnedCommentId).toBe('t1_comment_1');
    expect(s1.commentId).toBe('t1_comment_2');
    expect(submittedComments.length).toBe(2);

    // Comment #1: APP pinned summary comment on the post
    expect(submittedComments[0]).toMatchObject({
      id: 't1_comment_1',
      parentId: 't3_daily_post_1',
      runAs: 'APP',
      distinguished: true,
      stickied: true,
    });
    expect(submittedComments[0]!.text).not.toContain(secret.trueId);
    expect(kv.get(pinnedCommentKey('t3_daily_post_1'))).toBe('t1_comment_1');

    // Comment #2: USER spoiler-free receipt replying directly under pinnedCommentId
    expect(submittedComments[1]).toMatchObject({
      id: 't1_comment_2',
      parentId: 't1_comment_1',
      runAs: 'USER',
    });
    expect(submittedComments[1]!.text).not.toContain(secret.trueId);

    // Share comment #2 -> idempotent, zero duplicate Reddit spam!
    const s2Res = await app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24' }),
    });
    expect(s2Res.status).toBe(200);
    const s2 = await s2Res.json();
    expect(s2.alreadyShared).toBe(true);
    expect(s2.pinnedCommentId).toBe('t1_comment_1');
    expect(s2.repliedToPinned).toBe(true);
    expect(submittedComments.length).toBe(2);
  });

  it('pre-creates & stickies a pinned summary comment in createDailyPost and degrades gracefully if sticky fails', async () => {
    const { runtime, kv, submittedComments, setPostId, app } = createTestRuntime({
      fixedDateIso: '2026-11-26T00:00:05Z',
    });

    const createdPost = await createDailyPost({
      reddit: runtime.reddit,
      redis: runtime.redis,
      now: runtime.now,
    });

    expect(createdPost.id).toMatch(/^t3_post_/);
    expect(submittedComments.length).toBe(1);
    expect(submittedComments[0]).toMatchObject({
      parentId: createdPost.id,
      runAs: 'APP',
      distinguished: true,
      stickied: true,
    });
    const cachedPinnedId = kv.get(pinnedCommentKey(createdPost.id));
    expect(cachedPinnedId).toBe(submittedComments[0]!.id);

    // Subsequent player share on this post reuses cached pinnedCommentId (no second APP comment!)
    setPostId(createdPost.id);
    await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-26', decision: 'PASS' }),
    });
    const shareRes = await app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-26' }),
    });
    expect(shareRes.status).toBe(200);
    const shareJson = await shareRes.json();
    expect(shareJson.repliedToPinned).toBe(true);
    expect(shareJson.pinnedCommentId).toBe(cachedPinnedId);
    expect(submittedComments.length).toBe(2);
    expect(submittedComments[1]!.parentId).toBe(cachedPinnedId);
    expect(submittedComments[1]!.runAs).toBe('USER');

    // Graceful degradation: distinguish(true) throws -> comment still created & cached, post succeeds
    const noStickyEnv = createTestRuntime({
      fixedDateIso: '2026-11-27T00:00:05Z',
      failDistinguish: true,
    });
    const post2 = await createDailyPost({
      reddit: noStickyEnv.runtime.reddit,
      redis: noStickyEnv.runtime.redis,
      now: noStickyEnv.runtime.now,
    });
    expect(post2.id).toMatch(/^t3_post_/);
    expect(noStickyEnv.submittedComments.length).toBe(1);
    expect(noStickyEnv.submittedComments[0]!.stickied).toBe(false);
    expect(noStickyEnv.kv.get(pinnedCommentKey(post2.id))).toBe(noStickyEnv.submittedComments[0]!.id);

    // Graceful degradation: APP comment fails completely -> createDailyPost still returns the post!
    const failCommentEnv = createTestRuntime({
      fixedDateIso: '2026-11-28T00:00:05Z',
      failAppComment: true,
    });
    const post3 = await createDailyPost({
      reddit: failCommentEnv.runtime.reddit,
      redis: failCommentEnv.runtime.redis,
      now: failCommentEnv.runtime.now,
    });
    expect(post3.id).toMatch(/^t3_post_/);
    expect(failCommentEnv.submittedComments.length).toBe(0);
  });

  it('prevents concurrent duplicate pinned summary comments via Redis SET NX lock', async () => {
    const env = createTestRuntime({
      fixedDateIso: '2026-11-24T12:00:00Z',
      submitCommentDelayMs: 25,
    });

    // Two distinct players solve today's case on a cold post (no pinned comment yet)
    env.setUser('t2_race_1', 'inspector_one');
    await env.app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: 'PASS' }),
    });

    env.setUser('t2_race_2', 'inspector_two');
    await env.app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: 'PURGE' }),
    });

    // Fire two concurrent /share-comment requests with distinct users sharing the same Redis & post
    const runtimeUser1: AppRuntime = {
      ...env.runtime,
      getContext: () => ({
        postId: 't3_daily_post_1',
        subredditName: 'r/TuringBorderTest',
        userId: 't2_race_1',
        username: 'inspector_one',
      }),
    };
    const runtimeUser2: AppRuntime = {
      ...env.runtime,
      getContext: () => ({
        postId: 't3_daily_post_1',
        subredditName: 'r/TuringBorderTest',
        userId: 't2_race_2',
        username: 'inspector_two',
      }),
    };
    const app1 = createApiRouter(runtimeUser1);
    const app2 = createApiRouter(runtimeUser2);

    const [r1, r2] = await Promise.all([
      app1.request('/share-comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateStr: '2026-11-24', note: 'Probe #2 made me pause!' }),
      }),
      app2.request('/share-comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateStr: '2026-11-24', note: 'That polygraph trace was intense!' }),
      }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const j1 = await r1.json();
    const j2 = await r2.json();

    const appComments = env.submittedComments.filter((c) => c.runAs === 'APP');
    const userComments = env.submittedComments.filter((c) => c.runAs === 'USER');

    // Strictly ONE pinned summary comment created despite concurrent race!
    expect(appComments.length).toBe(1);
    expect(appComments[0]!.stickied).toBe(true);
    expect(userComments.length).toBe(2);
    expect(userComments[0]!.parentId).toBe(appComments[0]!.id);
    expect(userComments[1]!.parentId).toBe(appComments[0]!.id);
    expect(j1.pinnedCommentId).toBe(appComments[0]!.id);
    expect(j2.pinnedCommentId).toBe(appComments[0]!.id);
  });

  it('degrades gracefully when postId is absent or lazy pinned comment creation fails', async () => {
    // 1. Missing postId (e.g. detached preview) -> fallbackCopyOnly: true
    const noPostEnv = createTestRuntime({
      fixedDateIso: '2026-11-24T12:00:00Z',
      postId: undefined,
    });
    await noPostEnv.app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: 'PASS' }),
    });
    const noPostShare = await noPostEnv.app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', note: 'That voice curve was wild!' }),
    });
    expect(noPostShare.status).toBe(200);
    const noPostJson = await noPostShare.json();
    expect(noPostJson.shared).toBe(false);
    expect(noPostJson.fallbackCopyOnly).toBe(true);
    expect(noPostJson.receiptText).toContain('> “That voice curve was wild!”');

    // 2. APP pinned comment fails -> gracefully falls back to replying directly to postId
    const fallbackEnv = createTestRuntime({
      fixedDateIso: '2026-11-24T12:00:00Z',
      failAppComment: true,
    });
    await fallbackEnv.app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24', decision: 'PASS' }),
    });
    const fbRes = await fallbackEnv.app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24' }),
    });
    expect(fbRes.status).toBe(200);
    const fbJson = await fbRes.json();
    expect(fbJson.shared).toBe(true);
    expect(fbJson.repliedToPinned).toBe(false);
    expect(fallbackEnv.submittedComments.length).toBe(1);
    expect(fallbackEnv.submittedComments[0]).toMatchObject({
      parentId: 't3_daily_post_1',
      runAs: 'USER',
    });
  });

  it('enforces debrief note length & anti-spoiler validation on /share-comment and appends clean notes', async () => {
    const { app, submittedComments } = createTestRuntime('2026-10-01T12:00:00Z');
    // Case #001 (2026-10-01) is Chen Mo (UNIT-K7, synth)
    const secret = generateDailyCase('2026-10-01');

    await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', decision: 'PURGE' }),
    });

    // 1. Rejects over-length note (>100 chars) without locking share
    const longRes = await app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', note: 'x'.repeat(101) }),
    });
    expect(longRes.status).toBe(400);
    const longJson = await longRes.json();
    expect(longJson.code).toBe('INVALID_SHARE_NOTE');
    expect(submittedComments.length).toBe(0);

    // 2. Rejects spoiler notes (suspect name, trueId, rule code, verdict word) without locking share
    for (const spoiler of [
      `Obviously ${secret.name} is guilty`,
      `Caught ${secret.trueId} right away`,
      'R-01 gave it away immediately',
      'Easy PURGE on turn one!',
    ]) {
      const badRes = await app.request('/share-comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateStr: '2026-10-01', note: spoiler }),
      });
      expect(badRes.status).toBe(400);
      const badJson = await badRes.json();
      expect(badJson.code).toBe('INVALID_SHARE_NOTE');
    }
    expect(submittedComments.length).toBe(0);

    // 3. Accepts clean single-line spoiler-free note (sanitizing Markdown & newlines)
    const okRes = await app.request('/share-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dateStr: '2026-10-01',
        note: '### **Probe #2**\nreally caught me off guard!',
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.shared).toBe(true);
    expect(okJson.note).toBe('Probe #2 really caught me off guard!');
    expect(okJson.receiptText).toContain('\n\n> “Probe #2 really caught me off guard!”');

    const userReply = submittedComments.find((c) => c.runAs === 'USER')!;
    expect(userReply.text).toContain('> “Probe #2 really caught me off guard!”');
    expect(userReply.text).not.toMatch(/\b(SYNTH|HUMAN|PURGE|PASS|R-0[1-6])\b/i);
  });

  it('aggregates daily Redis R-01–R-06 rule citation signal and strictly hides it before verdict lock', async () => {
    const { app, setUser } = createTestRuntime('2026-10-01T12:00:00Z');
    // Case #001 (2026-10-01) Chen Mo has R-01 (transit_memory) and R-03 (voice_acoustic) violations
    const secret = generateDailyCase('2026-10-01');
    const r01Field = secret.fields.find((f) => f.ruleRef === 'R-01')!;
    const r03Field = secret.fields.find((f) => f.ruleRef === 'R-03')!;

    // Player 1 cites R-01 & R-03, then stamps verdict
    setUser('t2_sig_1', 'inspector_alpha');
    await app.request('/confront', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', fieldId: r01Field.id, ruleCode: 'R-01' }),
    });
    await app.request('/confront', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', fieldId: r03Field.id, ruleCode: 'R-03' }),
    });
    const p1VerdictRes = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', decision: 'PURGE' }),
    });
    expect(p1VerdictRes.status).toBe(200);
    const p1Verdict = await p1VerdictRes.json();
    expect(p1Verdict.community.ruleDistribution.totalCitations).toBe(2);
    const p1R01 = p1Verdict.community.ruleDistribution.rules.find((r: { code: string }) => r.code === 'R-01');
    const p1R03 = p1Verdict.community.ruleDistribution.rules.find((r: { code: string }) => r.code === 'R-03');
    expect(p1R01).toMatchObject({ code: 'R-01', count: 1, pct: 50 });
    expect(p1R03).toMatchObject({ code: 'R-03', count: 1, pct: 50 });

    // Repeat /verdict by Player 1 must NOT double-count rule citations
    const p1DupRes = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', decision: 'PURGE' }),
    });
    const p1Dup = await p1DupRes.json();
    expect(p1Dup.alreadySolved).toBe(true);
    expect(p1Dup.community.ruleDistribution.totalCitations).toBe(2);

    // Player 2 (UNSOLVED) loads /splash and /daily -> MUST NOT receive ruleDistribution (anti-spoiler!)
    setUser('t2_sig_2', 'inspector_beta');
    const splashRes = await app.request('/splash');
    const splash = await splashRes.json();
    expect(splash.community.total).toBe(1);
    expect(splash.community.ruleDistribution).toBeUndefined();

    const unsolvedDailyRes = await app.request('/daily');
    const unsolvedDaily = await unsolvedDailyRes.json();
    expect(unsolvedDaily.session.solved).toBe(false);
    expect(unsolvedDaily.community.ruleDistribution).toBeUndefined();
    expect(JSON.stringify(unsolvedDaily)).not.toContain('"ruleDistribution"');

    // Player 2 cites R-01 and solves -> R-01 now leads at 2/3 (67%), R-03 at 1/3 (33%)
    await app.request('/confront', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', fieldId: r01Field.id, ruleCode: 'R-01' }),
    });
    const p2VerdictRes = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-10-01', decision: 'PURGE' }),
    });
    const p2Verdict = await p2VerdictRes.json();
    expect(p2Verdict.community.ruleDistribution.totalCitations).toBe(3);
    expect(p2Verdict.community.ruleDistribution.rules[0]).toMatchObject({
      code: 'R-01',
      count: 2,
      pct: 67,
    });
    expect(p2Verdict.community.ruleDistribution.rules[1]).toMatchObject({
      code: 'R-03',
      count: 1,
      pct: 33,
    });

    // Reloading /daily AFTER solving DOES expose ruleDistribution
    const solvedDailyRes = await app.request('/daily');
    const solvedDaily = await solvedDailyRes.json();
    expect(solvedDaily.session.solved).toBe(true);
    expect(solvedDaily.community.ruleDistribution.totalCitations).toBe(3);

    // Practice Archive citations on a past date must NOT mutate live rule counters
    const archSecret = generateDailyCase('2026-09-30');
    await app.request('/confront', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dateStr: '2026-09-30',
        fieldId: archSecret.fields[0]!.id,
        ruleCode: 'R-02',
      }),
    });
    const archVerdictRes = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-09-30', decision: 'PASS' }),
    });
    const archVerdict = await archVerdictRes.json();
    expect(archVerdict.community.ruleDistribution.totalCitations).toBe(0);
  });

  it('isolates Practice Archive from live daily stats and forbids resetting today', async () => {
    const { app } = createTestRuntime('2026-11-24T12:00:00Z');

    // Load yesterday's archive case (2026-11-23)
    const archRes = await app.request('/daily?date=2026-11-23');
    expect(archRes.status).toBe(200);
    const arch = await archRes.json();
    expect(arch.isPractice).toBe(true);

    // Solve archive case -> must NOT change today's community stats or user daily streak,
    // and must return percentile: null with zero fake "Top N%" in receipt!
    const vRes = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-23', decision: 'PASS' }),
    });
    expect(vRes.status).toBe(200);
    const vJson = await vRes.json();
    expect(vJson.userStats.streak).toBe(0);
    expect(vJson.community.total).toBe(0);
    expect(vJson.verdict.percentile).toBeNull();
    expect(vJson.verdict.receiptText).toContain('Practice Archive — Unranked');
    expect(vJson.verdict.receiptText).not.toMatch(/Top\s+\d+%/i);

    // Archive reset allowed
    const resetArch = await app.request('/reset-practice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-23' }),
    });
    expect(resetArch.status).toBe(200);
    const resetJson = await resetArch.json();
    expect(resetJson.session.solved).toBe(false);

    // Today's live check reset forbidden
    const resetToday = await app.request('/reset-practice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-24' }),
    });
    expect(resetToday.status).toBe(403);
  });

  it('returns percentile: null for the first daily inspector and real Redis bucket percentiles for subsequent inspectors', async () => {
    const { app, setUser } = createTestRuntime('2026-11-25T12:00:00Z');
    const secret = generateDailyCase('2026-11-25');
    const correctDecision = secret.isSynth ? 'PURGE' : 'PASS';
    const targetField = secret.fields.find((f) =>
      secret.isSynth ? f.isContradiction : f.isExemption
    )!;

    // Player 1: 0-probe blind guess -> first inspector today (percentile: null, score <= 68, Grade C)
    setUser('t2_p1', 'blind_guesser');
    const p1Res = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-25', decision: correctDecision }),
    });
    expect(p1Res.status).toBe(200);
    const p1 = await p1Res.json();
    expect(p1.community.total).toBe(1);
    expect(p1.verdict.score).toBeLessThanOrEqual(68);
    expect(p1.verdict.grade).toBe('C');
    expect(p1.verdict.percentile).toBeNull();
    expect(p1.verdict.receiptText).toContain('First Inspector Today');
    expect(p1.verdict.receiptText).not.toMatch(/Top\s+\d+%/i);

    // Player 2: thorough 2-probe + rule-cited solve -> real Redis percentile beating Player 1
    setUser('t2_p2', 'thorough_inspector');
    await app.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-25', question: secret.quickChips[0]!.question }),
    });
    await app.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-25', question: secret.quickChips[1]!.question }),
    });
    await app.request('/confront', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dateStr: '2026-11-25',
        fieldId: targetField.id,
        ruleCode: targetField.ruleRef,
      }),
    });
    const p2Res = await app.request('/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateStr: '2026-11-25', decision: correctDecision }),
    });
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect(p2.community.total).toBe(2);
    expect(p2.verdict.score).toBeGreaterThanOrEqual(90);
    expect(p2.verdict.grade).toBe('S');
    expect(p2.verdict.percentile).toBe(50); // Real rank #1 of 2 -> Top 50%
    expect(p2.verdict.receiptText).toContain('Top 50% (2 inspectors)');

    // Splash reflects live Redis count = 2
    const splashRes = await app.request('/splash');
    expect(splashRes.status).toBe(200);
    const splash = await splashRes.json();
    expect(splash.community.total).toBe(2);
  });
});
