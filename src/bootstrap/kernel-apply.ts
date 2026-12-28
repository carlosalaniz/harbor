// The root half of the `binder` permission (decision 193), run by harbor-kernel@<module>.service. Re-checks the
// module on disk, writes Harbor's modules-load.d + modprobe.d files (so binder is loaded again at every boot, before
// Docker starts any container) and loads it now. Never installs a package: a kernel without the module reports
// `missing` and the daemon tells the operator which package to install.
import { release } from 'node:os';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { loadConfig } from '../config.js';
import { BINDER, binderInstallHint, binderLoadConf, binderOptionsConf, kernelStatusFile, parseKernelModule, readBinderState, type KernelModule, type KernelStatusFile } from '../system/kernel.js';
import { exec } from './exec.js';
import type { RootExec } from './root-host.js';
import { writeStatusFile } from './safe-write.js';

export const MODPROBE_BIN = '/usr/sbin/modprobe';

// Decision 224: root steps load the modules they need themselves. A privileged app (redroid's init.rc, decision 193)
// can empty /proc/sys/kernel/modprobe, which turns the kernel's autoload off for the whole machine; `nft -f` then
// fails with "Could not process rule: No such file or directory" on the first expression whose module is not loaded.
// The nftables expressions Harbor's rulesets use that are separate modules on Ubuntu/Debian kernels (route chains,
// counters and sets are built into nf_tables):
export const EGRESS_NFT_MODULES = ['nft_chain_nat', 'nft_ct', 'nft_fib_inet', 'nft_masq', 'nft_nat', 'nft_redir', 'nft_reject_inet'] as const;
export const GUARD_NFT_MODULES = ['nft_ct'] as const;

// Best effort, one at a time: modprobe is a no-op for a loaded or built-in module, and a module this kernel does not
// have is left to the command that needs it, which says what is wrong.
export async function loadModules(h: Pick<RootExec, 'exec'>, modules: readonly string[]): Promise<void> {
  for (const m of modules) await h.exec(MODPROBE_BIN, [m], { timeoutMs: 30_000 });
}

export async function applyKernelStep(name: string, log: (m: string) => void): Promise<void> {
  const module = parseKernelModule(name);
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new HarborError('INVALID_REQUEST', 'kernel-step must run as root (it is started by harbor-kernel@.service)');
  await runKernelStep(module, loadConfig(`${PRODUCT.paths.etc}/harbor.json`).stateDir, log);
}

// Everything after the root check (exported for the unit tests, issue #16). `root` goes in front of the files it reads
// and writes: '/' = the machine.
export async function runKernelStep(module: KernelModule, stateDir: string, log: (m: string) => void, h: { exec: typeof exec; root: string; release: string } = { exec, root: '/', release: release() }): Promise<void> {
  const report = (state: KernelStatusFile['state'], message: string) => {
    try {
      // the folder is the daemon's (it made it before starting this unit); 0644 so it can read the verdict
      writeStatusFile(stateDir, kernelStatusFile(stateDir, module), JSON.stringify({ module, state, message, at: new Date().toISOString() }), { mode: 0o644 });
    } catch {
      /* the verdict is best effort; the daemon re-reads the kernel itself */
    }
    log(`${state}: ${message}`);
  };
  const rel = h.release;
  const state = readBinderState(h.root, rel);
  if (state === 'missing') {
    report('missing', `${BINDER.module} is not available for kernel ${rel}; install it with: ${binderInstallHint(rel)}`);
    throw new HarborError('KERNEL_MODULE_MISSING', `${BINDER.module} is not available for kernel ${rel}`);
  }
  try {
    writeFileSync(path.join(h.root, BINDER.optionsFile), binderOptionsConf(), { mode: 0o644 });
    writeFileSync(path.join(h.root, BINDER.loadFile), binderLoadConf(), { mode: 0o644 });
    if (state !== 'loaded') await h.exec(MODPROBE_BIN, [BINDER.module], { timeoutMs: 30_000 });
    if (readBinderState(h.root, rel) !== 'loaded') throw new Error(`${BINDER.module} loaded but the kernel has no binder file system`);
    report('ok', `${BINDER.module} is loaded and loads again at every boot`);
  } catch (e) {
    report('failed', e instanceof Error ? e.message : String(e));
    throw e;
  }
}
