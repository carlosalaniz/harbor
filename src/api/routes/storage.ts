// Disks, removable drives and folders of the machine.
import type { FastifyInstance } from 'fastify';
import { accessSync, constants as fsConstants, mkdirSync, existsSync as fsExists } from 'node:fs';
import { createFolder, listBlockDeviceNodes, listDevices, listFolders, listMounts } from '../../system/host-storage.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function storageRoutes(app: FastifyInstance, { config, service, devices }: ApiDeps, { requireAuth }: ApiGuards): void {
  const devices_ = devices; // the mount service, for routes that also list devices
  // --- host storage (for the folder picker; read-only except creating one named folder in a writable parent)
  const writable = (p: string) => {
    try {
      accessSync(p, fsConstants.W_OK | fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  app.get('/v1/host/storage', { preHandler: requireAuth, schema: { description: 'Disks (mounts), removable devices, the Harbor data folder, folders in use by apps, and install locations for whole encrypted apps.' } }, async () => {
    // A mounted removable drive lives in exactly one place: the Removable
    // section. The generic disk list skips its device node so it never shows twice.
    const devices = listDevices();
    const removableNodes = new Set(devices.filter((d) => d.mounted).map((d) => d.device));
    // A physically yanked drive can leave a stale /proc mount row behind
    // (kernel cleanup races the pull). Hide any /mnt or /media mount whose
    // /dev/* node no longer exists in lsblk — the drive is gone even if the
    // row is not. Never hide on a failed probe (null): a broken lsblk must
    // not make real disks vanish.
    const liveNodes = listBlockDeviceNodes();
    const mounts = listMounts(undefined, removableNodes).filter((m) => {
      if (!liveNodes) return true;
      if (!m.device.startsWith('/dev/')) return true;
      if (liveNodes.has(m.device)) return true;
      return !(m.mountpoint === '/mnt' || m.mountpoint.startsWith('/mnt/') || m.mountpoint === '/media' || m.mountpoint.startsWith('/media/'));
    });
    const views = devices_.driveViews(devices);
    return {
      dataFolder: { path: config.userDataDir, exists: fsExists(config.userDataDir), writable: fsExists(config.userDataDir) && writable(config.userDataDir) },
      mounts,
      devices: devices.map((d) => {
        const v = views.get(d.name);
        return { ...d, mountedBy: v?.mountedBy ?? null, attention: v?.attention ?? null, dismissed: v?.dismissed ?? false };
      }),
      inUse: service.foldersInUse(),
      storagePolicy: service.storagePolicy(),
      installCandidates: service.installCandidates(),
    };
  });
  app.get(
    '/v1/host/folders',
    { preHandler: requireAuth, schema: { description: 'Subfolders of a host folder (system locations hidden).', querystring: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
    async (req) => listFolders((req.query as { path: string }).path),
  );
  app.post(
    '/v1/host/folders',
    { preHandler: requireAuth, schema: { description: 'Create one new folder inside a parent the Harbor service account may write to.', body: { type: 'object', additionalProperties: false, required: ['parent', 'name'], properties: { parent: { type: 'string', minLength: 1, maxLength: 4096 }, name: { type: 'string', minLength: 1, maxLength: 64 } } } } },
    async (req, reply) => {
      const b = req.body as { parent: string; name: string };
      if (b.parent === config.userDataDir && !fsExists(config.userDataDir)) mkdirSync(config.userDataDir, { recursive: true, mode: 0o755 });
      return reply.status(201).send(createFolder(b.parent, b.name));
    },
  );
  app.post(
    '/v1/host/devices/:name/mount',
    { preHandler: requireAuth, schema: { description: 'Mount a removable device to /mnt/<label> (root oneshot, polkit-allowed); poll GET /v1/host/storage for the result.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.mount((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/unmount',
    { preHandler: requireAuth, schema: { description: 'Unmount a removable device (refused while an app uses a folder on it).', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.unmount((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/takeover',
    { preHandler: requireAuth, schema: { description: 'Let Harbor manage a drive another program (a desktop automount) mounted where Harbor cannot write: unmount it, mount it the Harbor way, and stop the desktop from automounting it (decision 122). Refused while an app uses it or files are open.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.takeover((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/dismiss',
    { preHandler: requireAuth, schema: { description: 'Hide a drive\'s attention card and notification until its condition changes (decision 122).', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => {
      const v = devices.dismiss((req.params as { name: string }).name);
      service.resolveDriveNotification(v.key);
      return v;
    },
  );
  app.get(
    '/v1/host/devices/:name/status',
    { preHandler: requireAuth, schema: { description: 'Mount/unmount progress for one removable device.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => devices.status((req.params as { name: string }).name) ?? { device: (req.params as { name: string }).name, state: 'unmounted', message: 'no mount operation recorded', mountpoint: null, at: null },
  );
  app.post(
    '/v1/host/devices/:name/format',
    { preHandler: requireAuth, schema: { description: 'Format a removable device as ext4 so it can hold encrypted apps (erases everything; refused while an app uses the drive). Poll GET /v1/host/devices/:name/format-status for the result.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.format((req.params as { name: string }).name, req.actor!)),
  );
  app.get(
    '/v1/host/devices/:name/format-status',
    { preHandler: requireAuth, schema: { description: 'Format progress for one removable device.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => devices.formatStatus((req.params as { name: string }).name) ?? { device: (req.params as { name: string }).name, state: 'unmounted', message: 'no format operation recorded', fsType: null, mountpoint: null, at: null },
  );
  app.put(
    '/v1/host/storage/policy',
    { preHandler: requireAuth, schema: { description: 'Removable-drive behaviour: auto-mount on insert, auto-start apps whose drive came back (both on by default).', body: { type: 'object', additionalProperties: false, properties: { autoMount: { type: 'boolean' }, autoStart: { type: 'boolean' } } } } },
    async (req) => service.setStoragePolicy(req.body as { autoMount?: boolean; autoStart?: boolean }),
  );
}
