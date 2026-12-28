import { Command, Option } from 'commander';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { productVersion } from '../daemon.js';
import { readCliState } from './client.js';
import { createDeps } from './context.js';
import { exitAfterFlush } from './exit.js';
import { groupHelp } from './help.js';
import { renameOldOptions } from './old-options.js';
import { reportError, wantsJson } from './report.js';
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
import { registerDrives } from './commands/drives.js';
import { registerNotifications } from './commands/notifications.js';
import { registerUpdates } from './commands/updates.js';
import { registerNetwork } from './commands/network.js';
import { registerAppearance } from './commands/appearance.js';
import { registerSelfUpdate } from './commands/self-update.js';
import { registerMachine } from './commands/machine.js';
import { registerRootSteps } from './commands/root-steps.js';
import { registerRecovery } from './commands/recovery.js';
import { registerTokenCommands } from './commands/tokens.js';

// One file per command group in commands/. Each registers its commands on the program and gets what they share (deps).
function buildProgram(json: boolean) {
  const program = new Command();
  // Commands copy these two when they are made, so they come first: a usage error is thrown (runCli reports it) and
  // with --json the parser's own text stays out of the way.
  program.exitOverride();
  if (json) program.configureOutput({ writeErr: () => undefined });
  program
    .name(PRODUCT.cliName)
    .description(`${PRODUCT.displayName} — the apps on your own machine`)
    .version(productVersion())
    .option('--url <url>', 'the address of Harbor', process.env['HARBOR_URL'] ?? readCliState()?.url ?? `http://localhost:${PRODUCT.defaults.managementPort}`)
    .option('--json', 'print JSON, also for errors', false)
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
  registerPackages(program, deps, productVersion());
  registerSources(program, deps);
  registerPublishing(program, deps);
  registerBackup(program, deps);
  registerAccount(program, deps);
  registerSystem(program, deps);
  registerStorage(program, deps);
  registerDrives(program, deps);
  registerNotifications(program, deps);
  registerUpdates(program, deps);
  registerNetwork(program, deps);
  registerAppearance(program, deps);
  registerSelfUpdate(program, deps);
  registerMachine(program, deps);
  registerRootSteps(program);
  registerRecovery(program, deps);
  registerTokenCommands(program, deps);
  program.addOption(new Option('--no-color').hideHelp());
  groupHelp(program);
  return { program, deps };
}

export async function runCli(argv: string[]): Promise<number> {
  const args = renameOldOptions(argv.slice(2));
  const { program, deps } = buildProgram(wantsJson(args));
  process.exitCode = undefined;
  try {
    await program.parseAsync(args, { from: 'user' });
    return Number(process.exitCode ?? 0); // a check that said no sets it
  } catch (e) {
    if (deps.reported() && e instanceof HarborError) return e.exitCode; // the operation was printed, with its error
    return reportError(e, program, args, wantsJson(args));
  }
}

if (process.argv[1] && /cli\/main\.(js|ts)$|\/harbor$/.test(process.argv[1])) {
  runCli(process.argv).then((code) => exitAfterFlush(code));
}
