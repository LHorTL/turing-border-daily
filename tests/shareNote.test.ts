import { describe, expect, it } from 'vitest';
import {
  SHARE_NOTE_MAX_LENGTH,
  formatReceiptWithNote,
  sanitizeShareNote,
  validateShareNote,
} from '../src/shared/shareNote';

describe('Spoiler-free debrief share note sanitizer & anti-spoiler guard', () => {
  it('sanitizes newlines, control/bidi chars, and Markdown injection into a clean single line', () => {
    expect(sanitizeShareNote('Line one\r\nLine two\t\tLine three')).toBe(
      'Line one Line two Line three'
    );
    expect(sanitizeShareNote('### **Probe #2** `changed` _my_ ~~mind~~!')).toBe(
      'Probe #2 changed my mind!'
    );
    expect(sanitizeShareNote('> - Almost missed that second clue!\u200B\u202E')).toBe(
      'Almost missed that second clue!'
    );
    expect(sanitizeShareNote('[Check this](not-a-url) out <script>alert(1)</script>')).toBe(
      'Check this out scriptalert(1)/script'
    );
  });

  it('accepts empty or clean spoiler-free conversational notes up to 100 characters', () => {
    expect(validateShareNote('')).toEqual({ ok: true, note: '' });
    expect(validateShareNote('   \n\t  ')).toEqual({ ok: true, note: '' });

    const good = validateShareNote('Probe #2 changed my mind — that polygraph spike was wild!', {
      suspectName: 'Chen Mo',
      trueId: 'UNIT-K7',
      passId: 'SUB-0942-B7',
    });
    expect(good).toEqual({
      ok: true,
      note: 'Probe #2 changed my mind — that polygraph spike was wild!',
    });

    const exactLimit = 'a'.repeat(SHARE_NOTE_MAX_LENGTH);
    expect(validateShareNote(exactLimit)).toEqual({ ok: true, note: exactLimit });

    const tooLong = 'a'.repeat(SHARE_NOTE_MAX_LENGTH + 1);
    const overRes = validateShareNote(tooLong);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.error).toContain('100 characters');
    }
  });

  it('blocks links, verdict words, rule codes, dynamic case identifiers, and giveaway clues', () => {
    const ctx = {
      suspectName: 'Dr. Victor Hale',
      trueId: 'ARCHON-0',
      passId: 'ARC-0000-OMEGA',
    };

    const blockedInputs = [
      'Check https://example.com for answers',
      'Visit www.spoiler.test right now',
      'Obviously a synth on turn one',
      'Definitely a machine or bot',
      'Easy purge today!',
      'Totally human, stamp pass!',
      'S**y**nth got caught immediately',
      'p u r g e them now',
      'Cited R-01 on the first check',
      'Classic r05 exemption',
      'Rule 3 gave it away',
      'Victor could not explain the numbers',
      'Caught ARCHON-0 cold',
      'Check archon0 badge ARC0000OMEGA',
      'Line 4 flooded years ago!',
      'That 2099 date was wild',
      'Saw 0.000 flatlock immediately',
      'Exact 4.00 Hz tremor!',
      'Acid rain grace saved them',
      'Blue Pendulum relay gave it away',
    ];

    for (const bad of blockedInputs) {
      const res = validateShareNote(bad, ctx);
      expect(res.ok, `Expected "${bad}" to be rejected`).toBe(false);
    }

    // Two-character given/family names like "Su Li" match full phrase without false-positiving on normal words
    const suLiCtx = { suspectName: 'Su Li', trueId: 'ECHO-09', passId: 'MED-7721-C4' };
    expect(validateShareNote('Su Li panicked on probe 3', suLiCtx).ok).toBe(false);
    expect(validateShareNote('Super subtle detail on the third question!', suLiCtx).ok).toBe(true);
  });

  it('appends valid sanitized notes as a clean blockquote on receipts', () => {
    const base = 'Turing Border · Daily Check #001 (2026-10-01)\n✅ Grade S';
    expect(formatReceiptWithNote(base, '')).toBe(base);
    expect(formatReceiptWithNote(base, '  Probe #2 changed my mind!  ')).toBe(
      `${base}\n\n> “Probe #2 changed my mind!”`
    );
  });
});
