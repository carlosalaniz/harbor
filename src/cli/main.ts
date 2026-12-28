import { Command, Option } from 'commander';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { productVersion } from '../daemon.js';
import { readCliState } from './client.js';
import { createDeps } from './context.js';
import { exitAfterFlush } from './exit.js';
import { registerSession } from './commands/session.js';
import { registerCatalog } from './commands/catalog.js';
import { registerApps } from './commands/apps.js';
import { registerLifecycle } from './commands/lifecycle.js';
import { registerConfigure } from './commands/configure.js';
import { registerEncryption } from './commands/encryption.js';
import { registerVpn } from './commands/vpn.js';
import { registerAccess } from './commands/access.js';
import { registerSpaces } from './commands/spaces.js';
import { registerPackages } from './commands/packages.js';
import { registerSources } from './commands/sources.js';
import { registerPublishing } from './commands/publishing.js';
import { registerBackup } from './commands/backup.js';
import { registerAccount } from './commands/account.js';
import { registerSystem } from './commands/system.js';
import { registerStorage } from './commands/storage.js';
import { registerNetwork } from './commands/network.js';
import { registerAppearance } from './commands/appearance.js';
import { registerSelfUpdate } from './commands/self-update.js';
import { registerMachine } from './commands/machine.js';
import { registerRootSteps } from './commands/root-steps.js';
import { registerRecovery } from './commands/recovery.js';

// One file per command group in commands/. Each registers its commands on the program and gets what they share (deps).
function buildProgram() {
  const program = new Command();
  program
    .name(PRODUCT.cliName)
    .description(`${PRODUCT.displayName} — local self-hosted application manager (preview)`)
    .version(productVersion())
    .option('--url <url>', 'daemon URL', process.env['HARBOR_URL'] ?? readCliState()?.url ?? `http://localhost:${PRODUCT.defaults.managementPort}`)
    .option('--json', 'machine-readable output', false)
    .option('--accept-permissions', 'accept the permissions a plan lists (a VPN app asking to create network tunnels, an app asking for the graphics card); needed with --yes', false)
    .showHelpAfterError();
  const deps = createDeps(program);
  registerSession(program, deps);
  registerCatalog(program, deps);
  registerApps(program, deps);
  registerLifecycle(program, deps);
  registerConfigure(program, deps);
  registerEncryption(program, deps);
  registerVpn(program, deps);
  registerAccess(program, deps);
  registerSpaces(program, deps);
  registerPackages(program, deps);
  registerSources(program, deps);
  registerPublishing(program, deps);
  registerBackup(program, deps);
  registerAccount(program, deps);
  registerSystem(program, deps);
  registerStorage(program, deps);
  registerNetwork(program, deps);
  registerAppearance(program, deps);
  registerSelfUpdate(program, deps);
  registerMachine(program, deps);
  registerRootSteps(program);
  registerRecovery(program, deps);
  program.addOption(new Option('--no-color').hideHelp());
  return { program, deps };
}

export async function runCli(argv: string[]): Promise<number> {
  const { program, deps } = buildProgram();
  try {
    await program.parseAsync(argv);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof HarborError) {
      if (deps.reported()) return e.exitCode;
      if (deps.globals().json) process.stdout.write(JSON.stringify(e.toBody(), null, 2) + '\n');
      else {
        process.stderr.write(`error ${e.code}: ${e.message}\n`);
        for (const d of e.details.slice(0, 5)) process.stderr.write(`  - ${d}\n`);
        if (e.nextAction) process.stderr.write(`next: ${e.nextAction}\n`);
        if (e.operationId) process.stderr.write(`operation: ${e.operationId}\n`);
      }
      return e.exitCode;
    }
    if ((e as { code?: string }).code === 'commander.helpDisplayed' || (e as { code?: string }).code === 'commander.version') return 0;
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
}

if (process.argv[1] && /cli\/main\.(js|ts)$|\/harbor$/.test(process.argv[1])) {
  runCli(process.argv).then((code) => exitAfterFlush(code));
}
