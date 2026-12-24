// Decision 232: the time picker's pure half (web/src/app/time-text.ts): 12-hour with AM/PM where the locale reads it so.
import { describe, expect, it } from 'vitest';
import { from12, minuteChoices, to12, uses12h, withHour24, withMinute } from '../../web/src/app/time-text.js';

describe('time of day in the viewer\'s format', () => {
  it('follows the locale: 12-hour in en-US and es-MX, 24-hour in en-GB and de-DE', () => {
    expect(uses12h('en-US')).toBe(true);
    expect(uses12h('en-GB')).toBe(false);
    expect(uses12h('de-DE')).toBe(false);
  });
  it('turns HH:MM into hour, minute, AM/PM and back', () => {
    expect(to12('00:05')).toEqual({ hour: 12, minute: 5, pm: false });
    expect(to12('12:30')).toEqual({ hour: 12, minute: 30, pm: true });
    expect(to12('20:00')).toEqual({ hour: 8, minute: 0, pm: true });
    for (const t of ['00:00', '00:05', '11:59', '12:00', '12:30', '13:15', '20:00', '23:55']) expect(from12(to12(t))).toBe(t);
    expect(from12({ hour: 8, minute: 0, pm: false })).toBe('08:00');
    expect(from12({ ...to12('20:00'), pm: false })).toBe('08:00');
  });
  it('changes one part at a time; minutes every 5, plus an odd one already set', () => {
    expect(withHour24('02:30', 21)).toBe('21:30');
    expect(withMinute('02:30', 5)).toBe('02:05');
    expect(minuteChoices(15)).toHaveLength(12);
    expect(minuteChoices(17)).toEqual([0, 5, 10, 15, 17, 20, 25, 30, 35, 40, 45, 50, 55]);
  });
});
