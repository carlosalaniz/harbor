// The command that lets Harbor use a drive somebody mounted themselves (a drive that Harbor mounts gets the right owner).
// No imports: the console shows it too.
export function letHarborWrite(dir: string): string {
  return `sudo install -d -o harbor -g harbor ${quoted(dir)}`;
}

// A folder that is somebody's own: its owner and everything in it stay as they are, only the folder itself also lets Harbor in.
export function letHarborWriteToo(dir: string): string {
  return `sudo chgrp harbor ${quoted(dir)} && sudo chmod g+rwx ${quoted(dir)}`;
}

const quoted = (dir: string): string => (/^[\w./-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`);
