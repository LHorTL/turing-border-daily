import { BORDER_MANUAL, BORDER_MANUAL_MAP } from '../../shared/rules';
import type {
  CommunityRuleDistribution,
  CommunityStats,
  RuleCitationStat,
  RuleCode,
  UserStats,
} from '../../shared/types';
import type { ServerSessionRecord } from './interrogation';
import { shiftUtcDate } from './caseGenerator';

export interface RedisSetOptions {
  nx?: boolean;
  xx?: boolean;
  expiration?: Date;
}

export interface RedisLike {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, options?: RedisSetOptions): Promise<unknown>;
  del?(...keys: string[]): Promise<unknown>;
  incrBy(key: string, value: number): Promise<number>;
}

export interface SubmittedComment {
  id: string;
  distinguish?(makeSticky?: boolean): Promise<void>;
}

export interface RedditLike {
  getCurrentUsername(): Promise<string | undefined>;
  submitComment(opts: {
    id: string;
    text: string;
    runAs?: 'USER' | 'APP';
  }): Promise<SubmittedComment>;
  submitCustomPost(opts: { title: string }): Promise<{ id: string }>;
}

export interface RequestContext {
  postId?: string;
  subredditName?: string;
  userId?: string;
  username?: string;
}

export interface AppRuntime {
  redis: RedisLike;
  reddit: RedditLike;
  getContext(): RequestContext;
  now?: () => Date;
  pinnedLockWaitMs?: number;
}

function parseIntSafe(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

function sessionKey(userKey: string, dateStr: string): string {
  return `tb:v1:session:${userKey}:${dateStr}`;
}

function userStatsKey(userKey: string): string {
  return `tb:v1:user:${userKey}:stats`;
}

function dailyKey(dateStr: string, metric: string): string {
  return `tb:v1:daily:${dateStr}:${metric}`;
}

export function pinnedCommentKey(postId: string): string {
  return `tb:v1:post:${postId}:pinned_comment`;
}

export function pinnedCommentLockKey(postId: string): string {
  return `tb:v1:post:${postId}:pinned_comment:lock`;
}

export function dailyPinnedCommentKey(dateStr: string): string {
  return `tb:v1:daily:${dateStr}:pinned_comment`;
}

export function formatPinnedThreadText(params: {
  caseNumber: number;
  dateStr: string;
}): string {
  const caseStr = String(params.caseNumber).padStart(3, '0');
  return [
    `**Turing Border · Daily Check #${caseStr} (${params.dateStr}) — Inspector Debrief Thread**`,
    '',
    'Reply here with your spoiler-free score receipt and tell fellow inspectors which clue tipped you off!',
    'Keep replies spoiler-free (no suspect names, rule numbers, or final verdict words) so everyone gets a clean inspection.',
  ].join('\n');
}

export interface EnsurePinnedCommentParams {
  redis: RedisLike;
  reddit: Pick<RedditLike, 'submitComment'>;
  postId: string;
  caseNumber: number;
  dateStr: string;
  waitMs?: number;
  maxWaitAttempts?: number;
}

export interface EnsurePinnedCommentResult {
  pinnedCommentId: string | null;
  created: boolean;
  stickied: boolean;
}

/**
 * Ensures a single distinguished + stickied spoiler-free debrief parent comment exists
 * for the given Reddit post. Uses Redis SET NX + TTL lock and double-checked reads so
 * concurrent post-creation or first-share requests never create duplicate pinned comments.
 */
export async function ensurePinnedSummaryComment(
  params: EnsurePinnedCommentParams
): Promise<EnsurePinnedCommentResult> {
  const {
    redis,
    reddit,
    postId,
    caseNumber,
    dateStr,
    waitMs = 120,
    maxWaitAttempts = 12,
  } = params;

  const cacheKey = pinnedCommentKey(postId);
  const existing = await redis.get(cacheKey);
  if (existing && existing.trim()) {
    return { pinnedCommentId: existing.trim(), created: false, stickied: false };
  }

  const lockKey = pinnedCommentLockKey(postId);
  const lockToken = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let lockAcquired = false;

  try {
    const lockRes = await redis.set(lockKey, lockToken, {
      nx: true,
      expiration: new Date(Date.now() + 15_000),
    });
    lockAcquired = lockRes === 'OK';
  } catch {
    lockAcquired = false;
  }

  if (lockAcquired) {
    try {
      const recheck = await redis.get(cacheKey);
      if (recheck && recheck.trim()) {
        return { pinnedCommentId: recheck.trim(), created: false, stickied: false };
      }

      const comment = await reddit.submitComment({
        id: postId,
        text: formatPinnedThreadText({ caseNumber, dateStr }),
        runAs: 'APP',
      });

      if (!comment?.id) {
        return { pinnedCommentId: null, created: false, stickied: false };
      }

      await Promise.all([
        redis.set(cacheKey, comment.id),
        redis.set(dailyPinnedCommentKey(dateStr), comment.id),
      ]);

      let stickied = false;
      if (typeof comment.distinguish === 'function') {
        try {
          await comment.distinguish(true);
          stickied = true;
        } catch (err) {
          console.warn('Unable to distinguish/sticky pinned summary comment:', err);
        }
      }

      return { pinnedCommentId: comment.id, created: true, stickied };
    } finally {
      try {
        if (typeof redis.del === 'function') {
          const owner = await redis.get(lockKey);
          if (owner === lockToken) {
            await redis.del(lockKey);
          }
        }
      } catch {
        // Lock expires automatically via TTL fallback
      }
    }
  }

  // Another concurrent worker holds the creation lock: wait briefly for the cached ID.
  for (let attempt = 0; attempt < maxWaitAttempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const ready = await redis.get(cacheKey);
    if (ready && ready.trim()) {
      return { pinnedCommentId: ready.trim(), created: false, stickied: false };
    }
  }

  return { pinnedCommentId: null, created: false, stickied: false };
}

export async function resolveUserIdentity(
  runtime: AppRuntime
): Promise<{ userKey: string; username: string }> {
  const ctx = runtime.getContext();
  let username = ctx.username;
  if (!username) {
    try {
      username = await runtime.reddit.getCurrentUsername();
    } catch {
      username = undefined;
    }
  }
  const cleanName = username?.trim() || 'inspector';
  const userKey = (ctx.userId?.trim() || cleanName).replace(/[^a-zA-Z0-9_-]/g, '_');
  return { userKey, username: cleanName };
}

export async function loadSession(
  redis: RedisLike,
  userKey: string,
  dateStr: string
): Promise<ServerSessionRecord | null> {
  const raw = await redis.get(sessionKey(userKey, dateStr));
  if (raw === undefined || raw === '') return null;
  try {
    return JSON.parse(raw) as ServerSessionRecord;
  } catch {
    return null;
  }
}

export async function saveSession(
  redis: RedisLike,
  userKey: string,
  dateStr: string,
  session: ServerSessionRecord
): Promise<void> {
  await redis.set(sessionKey(userKey, dateStr), JSON.stringify(session));
}

export async function loadUserStats(
  redis: RedisLike,
  userKey: string,
  username: string
): Promise<UserStats> {
  const raw = await redis.get(userStatsKey(userKey));
  if (raw === undefined || raw === '') {
    return {
      username,
      streak: 0,
      bestStreak: 0,
      solvedCount: 0,
      correctCount: 0,
      lastSolvedDate: null,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<UserStats>;
    return {
      username,
      streak: typeof parsed.streak === 'number' ? parsed.streak : 0,
      bestStreak: typeof parsed.bestStreak === 'number' ? parsed.bestStreak : 0,
      solvedCount: typeof parsed.solvedCount === 'number' ? parsed.solvedCount : 0,
      correctCount: typeof parsed.correctCount === 'number' ? parsed.correctCount : 0,
      lastSolvedDate: typeof parsed.lastSolvedDate === 'string' ? parsed.lastSolvedDate : null,
    };
  } catch {
    return {
      username,
      streak: 0,
      bestStreak: 0,
      solvedCount: 0,
      correctCount: 0,
      lastSolvedDate: null,
    };
  }
}

export async function updateUserStatsOnDailySolve(
  redis: RedisLike,
  userKey: string,
  username: string,
  dateStr: string,
  correct: boolean
): Promise<UserStats> {
  const stats = await loadUserStats(redis, userKey, username);

  if (stats.lastSolvedDate !== dateStr) {
    const yesterday = shiftUtcDate(dateStr, -1);
    const nextStreak = stats.lastSolvedDate === yesterday ? stats.streak + 1 : 1;
    stats.streak = nextStreak;
    stats.bestStreak = Math.max(stats.bestStreak, nextStreak);
    stats.solvedCount += 1;
    if (correct) stats.correctCount += 1;
    stats.lastSolvedDate = dateStr;
    await redis.set(userStatsKey(userKey), JSON.stringify(stats));
  }

  return stats;
}

export async function loadRuleDistribution(
  redis: RedisLike,
  dateStr: string
): Promise<CommunityRuleDistribution> {
  const rawCounts = await Promise.all(
    BORDER_MANUAL.map((rule) => redis.get(dailyKey(dateStr, `rule_${rule.code}`)))
  );
  const counts = rawCounts.map(parseIntSafe);
  const totalCitations = counts.reduce((sum, n) => sum + n, 0);

  const rules: RuleCitationStat[] = BORDER_MANUAL.map((rule, idx) => {
    const count = counts[idx] ?? 0;
    const pct = totalCitations > 0 ? Math.round((count / totalCitations) * 100) : 0;
    return {
      code: rule.code,
      shortLabel: rule.shortLabel,
      count,
      pct,
    };
  }).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  return { totalCitations, rules };
}

export async function loadCommunityStats(
  redis: RedisLike,
  dateStr: string,
  options?: { includeRuleDistribution?: boolean }
): Promise<CommunityStats> {
  const [totalRaw, passRaw, purgeRaw, correctRaw, ruleDistribution] = await Promise.all([
    redis.get(dailyKey(dateStr, 'total')),
    redis.get(dailyKey(dateStr, 'pass')),
    redis.get(dailyKey(dateStr, 'purge')),
    redis.get(dailyKey(dateStr, 'correct')),
    options?.includeRuleDistribution ? loadRuleDistribution(redis, dateStr) : Promise.resolve(undefined),
  ]);

  const total = parseIntSafe(totalRaw);
  const passCount = parseIntSafe(passRaw);
  const purgeCount = parseIntSafe(purgeRaw);
  const correctCount = parseIntSafe(correctRaw);

  const base: CommunityStats =
    total === 0
      ? {
          total: 0,
          passCount: 0,
          purgeCount: 0,
          passPct: 0,
          purgePct: 0,
          accuracyPct: 0,
        }
      : (() => {
          const purgePct = Math.round((purgeCount / total) * 100);
          const passPct = 100 - purgePct;
          const accuracyPct = Math.round((correctCount / total) * 100);
          return {
            total,
            passCount,
            purgeCount,
            passPct,
            purgePct,
            accuracyPct,
          };
        })();

  if (ruleDistribution !== undefined) {
    base.ruleDistribution = ruleDistribution;
  }

  return base;
}

function scoreToBucket(score: number): number {
  return Math.max(0, Math.min(10, Math.floor(score / 10)));
}

export async function recordDailyCommunityVote(
  redis: RedisLike,
  dateStr: string,
  decision: 'PASS' | 'PURGE',
  correct: boolean,
  score: number,
  citedRules: RuleCode[] = []
): Promise<{ community: CommunityStats; percentile: number | null }> {
  const bucket = scoreToBucket(score);
  const uniqueCitedRules = Array.from(
    new Set(citedRules.filter((code): code is RuleCode => Boolean(BORDER_MANUAL_MAP[code])))
  );

  await Promise.all([
    redis.incrBy(dailyKey(dateStr, 'total'), 1),
    redis.incrBy(dailyKey(dateStr, decision === 'PASS' ? 'pass' : 'purge'), 1),
    correct ? redis.incrBy(dailyKey(dateStr, 'correct'), 1) : Promise.resolve(0),
    redis.incrBy(dailyKey(dateStr, `bucket_${bucket}`), 1),
    ...uniqueCitedRules.map((code) => redis.incrBy(dailyKey(dateStr, `rule_${code}`), 1)),
  ]);

  const bucketReads = await Promise.all(
    Array.from({ length: 11 }, (_, idx) => redis.get(dailyKey(dateStr, `bucket_${idx}`)))
  );
  const counts = bucketReads.map(parseIntSafe);
  const totalScored = counts.reduce((sum, v) => sum + v, 0);
  let strictlyHigher = 0;
  for (let b = bucket + 1; b <= 10; b += 1) {
    strictlyHigher += counts[b] ?? 0;
  }

  // Real community percentile from Redis score buckets; null when <= 1 inspector (never fabricated)
  const percentile =
    totalScored <= 1
      ? null
      : Math.max(1, Math.min(99, Math.round(((strictlyHigher + 1) / totalScored) * 100)));

  const community = await loadCommunityStats(redis, dateStr, { includeRuleDistribution: true });
  return { community, percentile };
}
