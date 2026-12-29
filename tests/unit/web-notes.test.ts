import { describe, expect, it } from 'vitest';
import { NOTIFICATION_KINDS } from '../../src/notify/notifier.js';
import { noteGroups, noteIcon, severityWord } from '../../web/src/app/notes-text.js';

describe('the Notifications page', () => {
  it('draws a picture that fits the kind; a kind it does not know gets the bell', () => {
    expect(Object.fromEntries(['harbor-update', 'app-updated', 'source-refused', 'disk-pressure', 'drive-attention', 'backup-stale', 'tailnet-moved', 'delivery-failed', 'apps-locked', 'vpn-down', 'guard-busy', 'operation-failed', 'from-a-newer-harbor'].map((k) => [k, noteIcon(k)]))).toEqual({
      'harbor-update': 'update', 'app-updated': 'update', 'source-refused': 'update', 'disk-pressure': 'disk', 'drive-attention': 'disk', 'backup-stale': 'backup', 'tailnet-moved': 'reach', 'delivery-failed': 'reach', 'apps-locked': 'lock', 'vpn-down': 'shield', 'guard-busy': 'shield', 'operation-failed': 'bell', 'from-a-newer-harbor': 'bell',
    });
    // the bell is for the few kinds about an app (which show its icon) or about Harbor itself
    expect(NOTIFICATION_KINDS.filter((k) => noteIcon(k) === 'bell')).toEqual(['operation-failed', 'app-degraded', 'app-part-failing', 'database-damaged', 'operation-interrupted', 'plan-approval']);
  });
  it('splits new from earlier; one read during the visit stays among the new ones', () => {
    const items = [{ id: 'a', read: false }, { id: 'b', read: true }, { id: 'c', read: true }];
    expect(noteGroups(items, new Set())).toEqual({ fresh: [items[0]], earlier: [items[1], items[2]] });
    expect(noteGroups(items, new Set(['a', 'c']))).toEqual({ fresh: [items[0], items[2]], earlier: [items[1]] });
  });
  it('says in words what the colour says', () => {
    expect([severityWord('error'), severityWord('warning'), severityWord('info')]).toEqual(['Problem', 'Warning', null]);
  });
});
