// Is a try still running? Each one listens on a socket of its own while it runs. The system closes it when the program
// ends, however it ends, so a try that crashed is told apart from one in another window (a process number is not enough: it
// is given out again).
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TRY } from '../naming.js';

/** The temporary folder; /tmp when its path is so long that the system takes no socket in it (about 100 characters). */
export const tryTmp = (): string => (process.platform !== 'win32' && Buffer.byteLength(tmpdir()) > 75 ? '/tmp' : tmpdir());

/** Where the files of one run are. They hold the made-up passwords, so the folder is private and goes at the end. */
export const runDir = (run: string): string => path.join(tryTmp(), `${TRY.projectPrefix}${run}`);
export const runSocket = (run: string): string => (process.platform === 'win32' ? `\\\\.\\pipe\\${TRY.projectPrefix}${run}` : `${runDir(run)}.sock`);

/** Marks the run as alive until the returned function is called. */
export function holdRun(run: string): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createServer((s) => s.destroy());
    server.once('error', reject);
    server.listen(runSocket(run), () => resolve(() => new Promise((done) => server.close(() => done()))));
  });
}

export function runAlive(run: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(runSocket(run));
    const say = (alive: boolean) => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(2000, () => say(true));
    socket.once('connect', () => say(true));
    // anything but "nobody listens" (another user's try: no permission) counts as alive: it is not ours to remove
    socket.once('error', (e: NodeJS.ErrnoException) => say(e.code !== 'ENOENT' && e.code !== 'ECONNREFUSED'));
  });
}
