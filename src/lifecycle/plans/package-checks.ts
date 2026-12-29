import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Manifest, LoadedPackage } from '../../contracts/types.js';
import { gpuDto, gpuServicesOf } from '../../planner/gpu.js';
import type { PlanProposal } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import type { identityFor } from '../../planner/identity.js';
import { renderCompose } from '../../planner/render.js';
import { ComposeError } from '../../docker/adapter.js';
import type { Ctx } from '../context.js';

// What several plans find out about a package on this machine.

// Decision 179: the graphics card found now, recorded in plans of packages that grant gpu (undefined otherwise)
export async function planGpu(ctx: Ctx, manifest: Manifest): Promise<PlanProposal['gpu']> {
  if (!gpuServicesOf(manifest).length) return undefined;
  return gpuDto(await ctx.gpu.detect());
}

// Non-mutating Compose canonical validation of the prospective model, in a scratch directory.
export async function validateProspective(ctx: Ctx, pkg: LoadedPackage, identity: ReturnType<typeof identityFor>, endpoints: PlanProposal['endpoints']): Promise<void> {
  const builtImages = Object.fromEntries(Object.entries(pkg.release.builds ?? {}).map(([svc, b]) => [svc, b.tag]));
  const rendered = renderCompose({ manifest: pkg.manifest, compose: pkg.compose, identity, endpoints, secretValues: null, builtImages });
  const scratch = path.join(ctx.config.stateDir, 'scratch', identity.instanceId);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const file = path.join(scratch, 'compose.yaml');
  try {
    writeFileSync(file, rendered.yaml, { mode: 0o600 });
    await ctx.compose.config({ projectDir: scratch, projectName: identity.project, file }, 60_000);
  } catch (e) {
    if (e instanceof ComposeError) throw new HarborError('INVALID_PACKAGE', `Compose rejected the generated model: ${e.message}`);
    throw e;
  } finally {
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
  }
}
