import { describe, expect, it } from 'vitest';
import { recoveryCheckLines } from '../../src/recovery-check-text.js';

// Decision 233: the answer of a recovery-key check, one fact per line.
describe('recoveryCheckLines', () => {
  it('a wrong word count or a typo says only that', () => {
    expect(recoveryCheckLines({ wordCount: 11, unknownWords: [], current: null, apps: [] })).toEqual([{ tone: 'bad', text: 'That is 11 words; a recovery key has 12.' }]);
    expect(recoveryCheckLines({ wordCount: 12, unknownWords: [3], current: null, apps: [] })[0]!.text).toBe('Word 3 is not on the word list: check the spelling.');
    expect(recoveryCheckLines({ wordCount: 12, unknownWords: [3, 9], current: null, apps: [] })[0]!.text).toBe('Words 3, 9 are not on the word list: check the spelling.');
  });
  it('names the current card and groups the apps', () => {
    const lines = recoveryCheckLines({
      wordCount: 12,
      unknownWords: [],
      current: true,
      apps: [
        { instanceId: 'a', name: 'Immich', opens: false },
        { instanceId: 'b', name: 'Notes', opens: true },
        { instanceId: 'c', name: 'Photos', opens: null },
      ],
    });
    expect(lines.map((l) => l.text)).toEqual(['Yes: this is your current Harbor recovery key.', 'Opens: Notes.', 'Does not open: Immich.', 'Cannot check now (drive unplugged?): Photos.']);
    expect(recoveryCheckLines({ wordCount: 12, unknownWords: [], current: false, apps: [] })[0]).toEqual({ tone: 'bad', text: 'No: this is not your current Harbor recovery key.' });
    expect(recoveryCheckLines({ wordCount: 12, unknownWords: [], current: null, apps: [] })[0]!.tone).toBe('muted');
  });
});
