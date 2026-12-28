// What the console says while Harbor does not answer (#62), and the restarts it started itself. Pure, no imports.
export type Restart = 'reboot' | 'poweroff' | 'update';

// A restart that never came (or came long ago) must not explain a later outage.
const EXPECTED_MS = 15 * 60_000;
let expected: { kind: Restart; at: number } | null = null;

export function expectRestart(kind: Restart | null, now = Date.now()): void {
  expected = kind && { kind, at: now };
}
export function expectedRestart(now = Date.now()): Restart | null {
  return expected && now - expected.at < EXPECTED_MS ? expected.kind : null;
}

export function downText(why: Restart | null): { title: string; hint: string } {
  switch (why) {
    case 'reboot':
      return { title: 'This machine is restarting. Trying again…', hint: 'It can take a few minutes. This page comes back by itself.' };
    case 'poweroff':
      return { title: 'This machine is shut down.', hint: 'Turn it on again to use Harbor. This page then comes back by itself.' };
    case 'update':
      return { title: 'Harbor is updating and restarts. Trying again…', hint: 'It takes about a minute. Your apps keep running.' };
    case null:
      return { title: 'Harbor is not answering. Trying again…', hint: 'What you see is from before, and changes do not work until Harbor is back.' };
  }
}
