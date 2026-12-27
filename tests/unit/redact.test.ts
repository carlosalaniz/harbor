import { describe, expect, it } from 'vitest';
import { Redactor } from '../../src/system/redact.js';

// #65: what a person pastes in public carries none of these. Every value here is invented.
const none = new Redactor([]);

describe('redaction of text Harbor knows nothing about', () => {
  it.each<[string, string]>([
    ['app answered on 192.168.77.12:8080', 'app answered on [ip-1]:8080'],
    ['peer 2001:db8:4::7 and [fd12:3456::1]:443', 'peer [ip-1] and [[ip-2]]:443'],
    ['from ::ffff:203.0.113.9', 'from [ip-1]'],
    ['host ip-203-0-113-9.example.net', 'host [domain-1]'],
    ['nic 02:42:ac:11:00:02', 'nic [mac-1]'],
    ['mail to ana.lopez@example.com failed', 'mail to [email-1] failed'],
    ['sftp ana@nas refused', 'sftp [email-1] refused'],
    ['clone git@git.example.org:ana/secret-notes.git', 'clone [repository-1]'],
    ['source check https://github.com/ana-lopez/secret-notes@main failed', 'source check https://github.com/[path] failed'],
    ['GET https://ana:hunter2@files.example.org:8443/x?y=1.', 'GET https://[domain-1]:8443/[path].'],
    ['see photos.lopez.example, then https://photos.lopez.example/', 'see [domain-1], then https://[domain-1]/'],
    ['node attic.tail1234.ts.net', 'node [domain-1]'],
    ['github.com/ana-lopez/secret-notes main moved', 'github.com/[path] main moved'],
    ['pull ghcr.io/ana-lopez/diary:1.2 failed', 'pull ghcr.io/[path] failed'],
    ['pull analopez/diary:latest', 'pull [image-1]'],
    ['bind /mnt/ana-photos/2024 missing', 'bind /mnt/[folder-1] missing'],
    ['open "/media/ana/My Pictures/x.jpg": denied', 'open "/media/[folder-1]": denied'],
    ['-v /home/ana/docs:/data/docs:ro', '-v /home/[folder-1]:/[folder-2]:ro'],
    ['volume is /srv/harbor/diary, disk /dev/sdb1', 'volume is /srv/harbor/[folder-1], disk /dev/sdb1'],
    ['label /dev/disk/by-label/ANAS-DISK', 'label /dev/disk/[folder-1]'],
  ])('%s', (input, output) => {
    expect(new Redactor([]).text(input)).toBe(output);
  });

  it('masks secrets, whatever carries them', () => {
    const samples = [
      'password=hunter2-FIXTURE', 'DB_PASSWORD: "two words FIXTURE"', '"apiKey":"abc-FIXTURE"', 'authorization: Basic dXNlcjpGSVhUVVJF', 'sent Bearer abcdef-FIXTURE',
      'clone with ghp_FIXTUREfixtureFIXTURE', 'login tskey-fixture-FIXTURE', 'jwt eyJFSVhUVVJF.eyJGSVhUVVJF.FIXTURE', 'key FIXTUREFIXTUREFIXTUREFIXTUREFIXTUREFIXTURE1=', 'session FIXTUREaB3dEfGhIjKlMnOpQrStUv9',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTURE\n-----END OPENSSH PRIVATE KEY-----',
    ];
    for (const s of samples) {
      const out = none.text(s);
      expect(out, s).toContain('[secret]');
      expect(out, s).not.toMatch(/FIXTURE|dXNl|hunter2/i);
    }
  });

  it('leaves what a bug report needs', () => {
    for (const s of [
      'Harbor 0.57.0 on Ubuntu 24.04.1 LTS, Docker 29.1.3, kernel 6.8.0-45-generic',
      'probing http://127.0.0.1:18080/ (deadline 30s)',
      'operation 11111111-1111-4111-8111-111111111111 failed at 2026-12-27T10:00:00Z',
      'harbor-app-crypto@11111111-1111-4111-8111-111111111111:seal.service exited 1',
      '/var/lib/harbor/instances/11111111-1111-4111-8111-111111111111/runtime/compose.yaml is missing',
      'Error: bad thing at Object.createPlan (/opt/harbor/dist/src/lifecycle/service.js:120:7)',
      'catalog check failed: https://github.com/carlosalaniz/harbor-apps/releases/latest answered 503',
      'http://harbor.local/ on port 80',
      'POST /v1/plans answered 422',
      'hasToken: true',
    ])
      expect(none.text(s)).toBe(s);
  });

  it('a label of somebody else inside the text is not taken for ours', () => {
    expect(none.text('a \u{F0000} b')).toBe('a  b');
  });
});

describe('redaction of what this Harbor knows', () => {
  const r = new Redactor([
    { kind: 'user', value: 'Ana' },
    { kind: 'host', value: 'Attic box' },
    { kind: 'app', value: 'diary' },
    { kind: 'app', value: 'Our "private" Diary' },
    { kind: 'folder', value: '/mnt/My Photos' },
    { kind: 'domain', value: 'lopez.example' },
    { kind: 'user', value: 'harbor' },
    { kind: 'user', value: 'x' },
  ]);
  it('masks a name in every form, and only as a whole word', () => {
    expect(r.text('ANA opened diary; Anabel banana')).toBe('[user-1] opened [app-2]; Anabel banana');
    expect(r.text('attic-box.local, harbor-diary-1, Attic%20box')).toBe('[domain-2], harbor-[app-2]-1, [host-1]');
    expect(r.text('/mnt/My Photos/2024/a.jpg and lopez.example')).toBe('/mnt/[folder-1]/… and [domain-1]');
    expect(r.text('harbor started x')).toBe('harbor started x');
  });
  it('reads a JSON log line, also after a journal prefix, and keeps it JSON', () => {
    const line = '2026-12-27T10:00:00+0000 harbor[12]: ' + JSON.stringify({ level: 'info', msg: 'renamed Our "private" Diary', actor: 'ana', token: 'abc', url: 'https://git.example.org/ana/x' });
    const out = r.line(line);
    expect(out.startsWith('2026-12-27T10:00:00+0000 harbor[12]: {')).toBe(true);
    expect(JSON.parse(out.slice(out.indexOf('{')))).toEqual({ level: 'info', msg: 'renamed [app-1]', actor: '[user-1]', token: '[secret]', url: 'https://[domain-3]/[path]' });
  });
  it('walks a value and leaves the named plain fields', () => {
    expect(r.value({ name: 'diary', state: 'diary', deep: [{ secretKey: 'v', hasSecret: true, n: 3 }] }, new Set(['state']))).toEqual({ name: '[app-2]', state: 'diary', deep: [{ secretKey: '[secret]', hasSecret: true, n: 3 }] });
  });

  it('knows a name with any separator: a host name, a URL, a systemd unit', () => {
    const r = new Redactor([{ kind: 'name', value: 'attic-box' }]);
    for (const form of ['attic-box', 'Attic Box', 'attic_box', 'Attic%20Box', 'mnt-attic\\x2dbox.mount']) expect(r.text(`x ${form} y`), form).not.toMatch(/attic/i);
    expect(r.text('atticbox boxes')).toBe('atticbox boxes');
  });
});
