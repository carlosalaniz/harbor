import { describe, expect, it } from 'vitest';
import { reachText } from '../../web/src/app/reach-text.js';

describe('who can reach an app (#60: the install page and the review share these words)', () => {
  it.each([
    [{ home: false, tailscale: false, internet: false }, 'Only you, on this machine'],
    [{ home: false, tailscale: true, internet: false }, 'This machine and Tailscale'],
    [{ home: true, tailscale: false, internet: false }, 'Your home network'],
    [{ home: true, tailscale: true, internet: false }, 'Your home network and Tailscale'],
    [{ home: true, tailscale: false, internet: true }, 'Your home network and the internet'],
    [{ home: false, tailscale: true, internet: true }, 'This machine, Tailscale and the internet'],
  ])('%j reads %s', (reach, text) => {
    expect(reachText(reach)).toBe(text);
  });
});
