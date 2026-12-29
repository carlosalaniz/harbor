import { describe, expect, it } from 'vitest';
import { notificationActions, notificationLink } from '../../src/lifecycle/service.js';

// Decision 164: every notification brings its own call to action, derived from its kind.
describe('notification actions', () => {
  it('a Harbor release offers Install now', () => {
    expect(notificationActions('harbor-update', null)).toEqual([{ label: 'Install now', do: 'update-harbor', route: null }]);
    expect(notificationLink('harbor-update')).toBe('#/settings/overview');
  });
  it('app actions appear only when the row names an app', () => {
    expect(notificationActions('update-available', 'i1')).toEqual([{ label: 'Update now', do: 'update-app', route: null }]);
    expect(notificationActions('update-available', null)).toEqual([]);
    // decision 176: automatic updates say what happened
    expect(notificationActions('app-updated', 'i1')).toEqual([{ label: 'Open app', do: 'open-app', route: null }]);
    expect(notificationActions('auto-update-held', 'i1')).toEqual([{ label: 'Update now', do: 'update-app', route: null }, { label: 'Open Backups', do: 'route', route: '#/settings/backups' }]);
    expect(notificationActions('home-locked', 'i1')[0]).toMatchObject({ label: 'Unlock', do: 'open-app' });
  });
  it('a failed backup retries first, then points at Backups', () => {
    expect(notificationActions('backup-failed', 'i1').map((a) => a.do)).toEqual(['back-up-now', 'route']);
    expect(notificationActions('backup-target', null)).toEqual([{ label: 'Open Backups', do: 'route', route: '#/settings/backups' }]);
  });
  it('drives and disks go to Storage; unknown kinds offer nothing', () => {
    expect(notificationActions('device-mount-failed', null)[0]!.route).toBe('#/settings/storage');
    expect(notificationActions('disk-pressure', null)[0]!.route).toBe('#/settings/storage');
    // decision 177: a failed every-app Tailscale address points at the Tailscale page, where it can be retried
    expect(notificationLink('tailnet-all-failed')).toBe('#/publishing/tailscale');
    expect(notificationActions('tailnet-all-failed', 'i1').map((a) => a.label)).toEqual(['Open Tailscale settings', 'Open app']);
    expect(notificationLink('tailnet-key-expiring')).toBe('#/publishing/tailscale');
    expect(notificationActions('tailnet-key-expiring', null).map((a) => a.label)).toEqual(['Open Tailscale settings']);
    expect(notificationActions('something-new', 'i1')).toEqual([]);
    expect(notificationActions('apps-locked', null)).toEqual([]); // #60: the login itself is the action
  });
});
