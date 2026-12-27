import { accessSync, constants } from 'node:fs';
import { loadConfig, type DaemonConfig } from '../config.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';

// Where bootstrap writes the daemon's config: the default for commands that work on this machine's own files.
export const LOCAL_CONFIG = `${PRODUCT.paths.etc}/harbor.json`;

// The config and the state belong to root and the harbor user: without sudo, say so instead of "EACCES".
export function loadLocalConfig(file: string): DaemonConfig {
  try {
    accessSync(file, constants.R_OK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EACCES') throw new HarborError('INVALID_REQUEST', `only an administrator of this machine can read ${file}`, { nextAction: 'Run the same command with sudo in front.' });
  }
  return loadConfig(file);
}
