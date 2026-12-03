export const SHARE_NOTE_MAX_LENGTH = 100;

export interface ShareNoteValidationContext {
  suspectName?: string;
  trueId?: string;
  passId?: string;
}

export type ShareNoteValidationResult =
  | { ok: true; note: string }
  | { ok: false; error: string };

const HONORIFIC_STOPWORDS = new Set(['dr', 'mr', 'mrs', 'ms', 'prof', 'cmdr', 'sgt', 'cpt', 'eng']);

const URL_PATTERN = /\b(?:https?:\/\/|www\.)/i;

const SPOILER_PATTERNS: RegExp[] = [
  // Direct verdict / classification / answer keywords
  /\b(?:synth|synths|synthetic|android|robot|cyborg|machine|machines|bot|bots|human|humans|citizen|purge|purged|purging|pass|passed|passing|approve|approved|approving|guilty|innocent|impostor|imposter|covert)\b/i,
  // Spaced-out verdict obfuscations (e.g. "p u r g e", "s y n t h")
  /\b(?:s\s+y\s+n\s+t\s+h|h\s+u\s+m\s+a\s+n|p\s+u\s+r\s+g\s+e|p\s+a\s+s\s+s)\b/i,
  // Specific Silent Protocol rule numbers (R-01 .. R-06)
  /\br[\s\-_.]*0?[1-6]\b/i,
  /\brule\s*0?[1-6]\b/i,
  // High-signal case giveaways unique to specific verdict branches
  /\bline[\s\-_]*4\b/i,
  /\b2099\b/i,
  /\b0\.000\b|\bflatlock\b|\bpid\b/i,
  /\b4\.00\s*hz\b|\bsine[\s\-_]*wave\b/i,
  /\bacid[\s\-_]*rain\b|\bnitroglycerin\b|\bgrace\b/i,
  /\bblue[\s\-_]*pendulum\b|\b433\s*mhz\b/i,
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Collapses a user note into a clean, single-line plain-text string free of
 * control characters, bidirectional overrides, and Reddit Markdown injection syntax.
 */
export function sanitizeShareNote(raw: unknown): string {
  if (typeof raw !== 'string') return '';

  // Normalize line breaks and tabs to spaces, strip control & invisible format characters
  let cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '');

  // Unwrap Markdown links [label](url) to just label
  cleaned = cleaned.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

  // Strip Markdown formatting & HTML/Reddit syntax characters (keep inline # for "Probe #2")
  cleaned = cleaned.replace(/[`*_~|<>^\\[\]]/g, '');

  // Collapse whitespace and strip leading Markdown heading/list/quote block prefixes
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  cleaned = cleaned.replace(/^[#\-+>:•]+\s*/, '').trim();

  return cleaned;
}

function buildDynamicSpoilerError(): string {
  return 'Spoiler guard: avoid verdict words (PASS/PURGE/SYNTH/HUMAN), rule codes (R-01–R-06), suspect names, or specific giveaway clues. Try a spoiler-free hint like "Probe #2 changed my mind!"';
}

function containsCaseSpoiler(cleaned: string, ctx: ShareNoteValidationContext): boolean {
  const normalizedWords = cleaned.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const squashed = cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '');

  if (ctx.suspectName) {
    const cleanName = ctx.suspectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const tokens = cleanName.split(/\s+/).filter((t) => t.length > 0 && !HONORIFIC_STOPWORDS.has(t));
    if (tokens.length > 0) {
      const fullPhraseRx = new RegExp(`\\b${tokens.map(escapeRegExp).join('\\s+')}\\b`, 'i');
      if (fullPhraseRx.test(normalizedWords)) {
        return true;
      }
      for (const token of tokens) {
        if (token.length >= 3) {
          const tokenRx = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i');
          if (tokenRx.test(normalizedWords)) {
            return true;
          }
        }
      }
    }
  }

  for (const identifier of [ctx.trueId, ctx.passId]) {
    if (!identifier) continue;
    const normId = identifier.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const squashId = identifier.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (normId.length >= 3) {
      const idRx = new RegExp(`\\b${escapeRegExp(normId)}\\b`, 'i');
      if (idRx.test(normalizedWords)) return true;
    }
    if (squashId.length >= 4 && squashed.includes(squashId)) {
      return true;
    }
  }

  return false;
}

export function validateShareNote(
  raw: unknown,
  ctx: ShareNoteValidationContext = {}
): ShareNoteValidationResult {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, note: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Debrief note must be plain text.' };
  }

  const rawSingleLine = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (URL_PATTERN.test(rawSingleLine)) {
    return { ok: false, error: 'Links are not allowed in debrief notes.' };
  }

  if (rawSingleLine.length > SHARE_NOTE_MAX_LENGTH) {
    return {
      ok: false,
      error: `Debrief note must be ${SHARE_NOTE_MAX_LENGTH} characters or fewer.`,
    };
  }

  const cleaned = sanitizeShareNote(rawSingleLine);
  if (cleaned.length === 0) {
    return { ok: true, note: '' };
  }

  if (cleaned.length > SHARE_NOTE_MAX_LENGTH) {
    return {
      ok: false,
      error: `Debrief note must be ${SHARE_NOTE_MAX_LENGTH} characters or fewer.`,
    };
  }

  const normalizedWords = cleaned.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
  for (const pattern of SPOILER_PATTERNS) {
    if (pattern.test(cleaned) || pattern.test(normalizedWords)) {
      return { ok: false, error: buildDynamicSpoilerError() };
    }
  }

  if (containsCaseSpoiler(cleaned, ctx)) {
    return { ok: false, error: buildDynamicSpoilerError() };
  }

  return { ok: true, note: cleaned };
}

export function formatReceiptWithNote(baseReceipt: string, note?: string): string {
  const clean = sanitizeShareNote(note ?? '');
  if (!clean) return baseReceipt;
  return `${baseReceipt}\n\n> “${clean}”`;
}
