// smb.conf and the accounts file from the state. PURE.

// Only a home network, this machine and Tailscale (100.64.0.0/10) may talk to Samba: a router that forwards the port, or
// a machine with a public address, does not put the folders on the internet.
export const ALLOWED = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'];

// What a folder far over its limit still allows: everything but adding data and making folders (0x4, FILE_APPEND_DATA).
// Without the write bit Samba makes the whole folder read-only, and nobody could delete anything to make room.
export const NO_MORE = '0x001f01fb';
export const shareAcl = (blocked) => `S-1-1-0:ALLOWED/0x0/${blocked ? NO_MORE : 'FULL'}`;

export const ownerAccount = (uid) => (uid === 0 ? 'root' : `files-${uid}`);

// `owners`: folder id -> uid of its directory. Samba works as that user inside, so files belong to who owns the folder,
// whoever put them there, and nothing that was there before changes hands.
export function smbConf(state, { files, run, config, owners, dfree }) {
  const lines = [
    '# Written by Network Drive at every change. Do not edit.',
    '[global]',
    'server role = standalone server',
    'server string = Network Drive',
    'netbios name = NETWORK-DRIVE',
    'disable netbios = yes',
    'smb ports = 445',
    'server min protocol = SMB2_10',
    'map to guest = never',
    'restrict anonymous = 2',
    `hosts allow = ${ALLOWED.join(' ')}`,
    'hosts deny = ALL',
    `passdb backend = tdbsam:${config}/samba/passdb.tdb`,
    `private dir = ${config}/samba`,
    ...['lock directory', 'state directory', 'cache directory', 'pid directory', 'ncalrpc dir'].map((k) => `${k} = ${run}/${k.split(' ')[0]}`),
    'log level = 1',
    'load printers = no',
    'printcap name = /dev/null',
    'disable spoolss = yes',
    'access based share enum = yes',
    'dfree cache time = 0',
    'use sendfile = yes',
    'vfs objects = catia fruit streams_xattr',
    'fruit:metadata = stream',
    'fruit:model = MacSamba',
    'fruit:posix_rename = yes',
    'fruit:veto_appledouble = no',
    'fruit:wipe_intentionally_left_blank_rfork = yes',
    'fruit:delete_empty_adfiles = yes',
  ];
  const login = new Map(state.people.filter((p) => p.active).map((p) => [p.id, p.login]));
  for (const f of state.folders) {
    const names = (level) => Object.entries(f.access).flatMap(([id, l]) => (login.has(id) && (level === 'any' || l === level) ? [login.get(id)] : []));
    const all = names('any');
    if (!f.shared || !all.length) continue; // an empty `valid users` lets everybody in
    lines.push(
      `[${f.name}]`,
      `path = ${files}/${f.name}`,
      `valid users = ${all.join(' ')}`,
      'read only = yes',
      ...(names('write').length ? [`write list = ${names('write').join(' ')}`] : []),
      `force user = ${ownerAccount(owners[f.id] ?? 0)}`,
      'create mask = 0664',
      'directory mask = 0775',
      ...(f.limit === null ? [] : [`dfree command = ${dfree}`]),
      ...(f.timeMachine ? ['fruit:time machine = yes', ...(f.limit === null ? [] : [`fruit:time machine max size = ${Math.floor(f.limit / 1e6)}M`])] : []),
    );
  }
  return `${lines.join('\n')}\n`;
}

// /etc/passwd and /etc/group: the ones of the image, the people, and one account per owner of a folder.
export function accounts(base, state, owners) {
  const uids = [...new Set(Object.values(owners))].filter((u) => u !== 0).sort((a, b) => a - b);
  const extra = [...uids.map((u) => [ownerAccount(u), u]), ...state.people.map((p) => [p.login, p.uid])];
  return {
    passwd: base.passwd.replace(/\n*$/, '\n') + extra.map(([n, u]) => `${n}:x:${u}:${u}::/nonexistent:/sbin/nologin\n`).join(''),
    group: base.group.replace(/\n*$/, '\n') + extra.map(([n, u]) => `${n}:x:${u}:\n`).join(''),
  };
}
