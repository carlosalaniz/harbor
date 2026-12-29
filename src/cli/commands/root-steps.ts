// The root half of work the daemon hands over: systemd runs these commands, people do not.
import type { Command } from 'commander';
import { HarborError } from '../../errors.js';

export function registerRootSteps(program: Command): void {
  program
    .command('tools-install <tool>', { hidden: true })
    .description('ROOT, run by harbor-tools-install@<tool>.service: install cockpit|portainer with the bootstrap recipe; the daemon records the result')
    .action(async (tool: string) => {
      const { applyToolInstall } = await import('../../bootstrap/tools-install-apply.js');
      await applyToolInstall(tool, (m) => process.stderr.write(`[tools-install] ${m}\n`));
    });

  program
    .command('device-mount <spec>', { hidden: true })
    .description('ROOT, run by harbor-device-mount@<name:action>.service: mount or unmount removable media (spec is "<name>:mount" or "<name>:unmount")')
    .action(async (spec: string) => {
      const m = /^([a-z]+[0-9]+):(mount|unmount)$/.exec(spec);
      if (!m) throw new HarborError('INVALID_REQUEST', `device-mount expects <name>:<mount|unmount>, got ${spec}`);
      const { applyDeviceMount } = await import('../../bootstrap/device-mount-apply.js');
      await applyDeviceMount(m[1]!, m[2] as 'mount' | 'unmount', (msg) => process.stderr.write(`[device-mount] ${msg}\n`));
    });

  program
    .command('device-format <name>', { hidden: true })
    .description('ROOT, run by harbor-device-mount@<name>:format.service: format a removable drive as ext4 (erases everything)')
    .action(async (name: string) => {
      if (!/^[a-z]+[0-9]+$/.test(name)) throw new HarborError('INVALID_REQUEST', `device-format expects a device name like sdb1, got ${name}`);
      const { applyDeviceFormat } = await import('../../bootstrap/device-format-apply.js');
      await applyDeviceFormat(name, (msg) => process.stderr.write(`[device-format] ${msg}\n`));
    });

  program
    .command('device-dispatch <spec>', { hidden: true })
    .description('ROOT, run by harbor-device-mount@.service: dispatch "<name>:mount", "<name>:unmount", "<name>:format" or "<name>:crypto-setup" to the right root step')
    .action(async (spec: string) => {
      const m = /^([a-z]+[0-9]+):(mount|unmount|takeover|format|crypto-setup)$/.exec(spec);
      if (!m) throw new HarborError('INVALID_REQUEST', `device-dispatch expects <name>:<mount|unmount|format|crypto-setup>, got ${spec}`);
      const name = m[1]!;
      const action = m[2]!;
      const log = (msg: string) => process.stderr.write(`[device-${action}] ${msg}\n`);
      if (action === 'format') {
        const { applyDeviceFormat } = await import('../../bootstrap/device-format-apply.js');
        await applyDeviceFormat(name, log);
        return;
      }
      if (action === 'crypto-setup') {
        const { applyDeviceCryptoSetup } = await import('../../bootstrap/device-crypto-apply.js');
        await applyDeviceCryptoSetup(name, log);
        return;
      }
      const { applyDeviceMount } = await import('../../bootstrap/device-mount-apply.js');
      await applyDeviceMount(name, action as 'mount' | 'unmount' | 'takeover', log);
    });

  program
    .command('device-crypto-setup <name>', { hidden: true })
    .description('ROOT, run by harbor-device-mount@<name>:crypto-setup.service: set up fscrypt metadata on a mounted drive')
    .action(async (name: string) => {
      if (!/^[a-z]+[0-9]+$/.test(name)) throw new HarborError('INVALID_REQUEST', `device-crypto-setup expects a device name like sdb1, got ${name}`);
      const { applyDeviceCryptoSetup } = await import('../../bootstrap/device-crypto-apply.js');
      await applyDeviceCryptoSetup(name, (msg) => process.stderr.write(`[device-crypto-setup] ${msg}\n`));
    });

  program
    .command('app-crypto <spec>', { hidden: true })
    .description('ROOT, run by harbor-app-crypto@<instanceId>:<action>.service: seal/unlock/lock/migrate one app home with fscrypt (request + key handed over by the daemon)')
    .action(async (spec: string) => {
      const { applyAppCrypto } = await import('../../bootstrap/app-crypto-apply.js');
      await applyAppCrypto(spec, (msg) => process.stderr.write(`[app-crypto] ${msg}\n`));
    });

  program
    .command('egress-step <action>', { hidden: true })
    .description('ROOT, run by harbor-egress@<action>.service: VPN and offline apps (firewall, routing, WireGuard tunnel; request + configuration handed over by the daemon)')
    .action(async (action: string) => {
      const { applyEgressStep } = await import('../../bootstrap/egress-apply.js');
      await applyEgressStep(action, (msg) => process.stderr.write(`[egress-step] ${msg}\n`));
    });

  program
    .command('guard-step <action>', { hidden: true })
    .description('ROOT, run by harbor-guard@<action>.service: Access Guard (the allowed-addresses firewall for public apps; request handed over by the daemon)')
    .action(async (action: string) => {
      const { applyGuardStep } = await import('../../bootstrap/guard-apply.js');
      await applyGuardStep(action, (msg) => process.stderr.write(`[guard-step] ${msg}\n`));
    });

  program
    .command('kernel-step <module>', { hidden: true })
    .description('ROOT, run by harbor-kernel@<module>.service: load a kernel driver an app asked for (binder) now and at every boot')
    .action(async (module: string) => {
      const { applyKernelStep } = await import('../../bootstrap/kernel-apply.js');
      await applyKernelStep(module, (msg) => process.stderr.write(`[kernel-step] ${msg}\n`));
    });

  program
    .command('egress-boot', { hidden: true })
    .description('ROOT, run by harbor-egress.service at boot (after nft loaded the firewall): routing rules for VPN apps')
    .action(async () => {
      const { egressBoot } = await import('../../bootstrap/egress-apply.js');
      await egressBoot((msg) => process.stderr.write(`[egress-boot] ${msg}\n`));
    });

  program
    .command('egress-tunnel-up', { hidden: true })
    .description('ROOT, run by harbor-vpn.service once the network is online: bring the apps\' VPN tunnel up')
    .action(async () => {
      const { egressTunnelUp } = await import('../../bootstrap/egress-apply.js');
      await egressTunnelUp((msg) => process.stderr.write(`[egress-tunnel-up] ${msg}\n`));
    });

  program
    .command('backup-step <requestId>', { hidden: true })
    .description('ROOT, run by harbor-backup@<requestId>.service: one restic step for app backups (request + secrets handed over by the daemon)')
    .action(async (requestId: string) => {
      const { applyBackupStep } = await import('../../bootstrap/backup-apply.js');
      await applyBackupStep(requestId, (msg) => process.stderr.write(`[backup-step] ${msg}\n`));
    });
}
