// The command that lets Harbor use a drive somebody mounted themselves (a drive that Harbor mounts gets the right owner).
// No imports: the console shows it too.
export function letHarborWrite(dir: string): string {
  const quoted = /^[\w./-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`;
  return `sudo install -d -o harbor -g harbor ${quoted}`;
}
