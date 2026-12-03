import { reddit, redis } from '@devvit/web/server';
import { getCaseNumber, getUtcDateStr } from './caseGenerator';
import {
  ensurePinnedSummaryComment,
  type RedditLike,
  type RedisLike,
} from './store';

export interface CreateDailyPostDeps {
  reddit?: Pick<RedditLike, 'submitCustomPost' | 'submitComment'>;
  redis?: RedisLike;
  now?: () => Date;
}

export const createDailyPost = async (deps?: CreateDailyPostDeps) => {
  const dateStr = getUtcDateStr(deps?.now ? deps.now() : new Date());
  const caseNumber = getCaseNumber(dateStr);
  const caseStr = String(caseNumber).padStart(3, '0');

  const redditClient: Pick<RedditLike, 'submitCustomPost' | 'submitComment'> = deps?.reddit ?? {
    submitCustomPost: (opts) => reddit.submitCustomPost(opts),
    submitComment: (opts) =>
      reddit.submitComment({
        id: opts.id as `t3_${string}` | `t1_${string}`,
        text: opts.text,
        runAs: opts.runAs ?? 'APP',
      }),
  };

  const redisClient: RedisLike = deps?.redis ?? {
    get: (key) => redis.get(key),
    set: (key, value, options) => redis.set(key, value, options),
    del: (...keys) => redis.del(...keys),
    incrBy: (key, value) => redis.incrBy(key, value),
  };

  const post = await redditClient.submitCustomPost({
    title: `Turing Border: Daily Check #${caseStr} (${dateStr}) — Pass or Purge?`,
  });

  try {
    await ensurePinnedSummaryComment({
      redis: redisClient,
      reddit: redditClient,
      postId: post.id,
      caseNumber,
      dateStr,
    });
  } catch (err) {
    console.warn('Unable to create/pin daily debrief summary comment:', err);
  }

  return post;
};
