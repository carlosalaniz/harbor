import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ApiErrorBody } from '../contracts/api.js';
import { HarborError, isErrorReason, type ErrorCode, type ErrorReason } from '../errors.js';
import { PRODUCT } from '../naming.js';

export function cliConfigDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  return process.env['HARBOR_CLI_CONFIG_DIR'] ?? path.join(xdg && xdg.length ? xdg : path.join(homedir(), '.config'), PRODUCT.codename);
}

interface CliState {
  url: string;
  token?: string;
  expiresAt?: string;
}

export function readCliState(): CliState | null {
  const file = path.join(cliConfigDir(), 'cli.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as CliState;
  } catch {
    return null;
  }
}

export function writeCliState(state: CliState): void {
  const dir = cliConfigDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'cli.json');
  writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function clearCliState(): void {
  const file = path.join(cliConfigDir(), 'cli.json');
  if (existsSync(file)) rmSync(file);
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function apiError(status: number, text: string): HarborError {
  const err = (parseJson(text) as ApiErrorBody | null)?.error;
  const opts: { nextAction?: string; details?: string[]; operationId?: string; reason?: ErrorReason } = {};
  if (err?.nextAction) opts.nextAction = err.nextAction;
  if (isErrorReason(err?.reason)) opts.reason = err.reason;
  if (err?.details) opts.details = err.details;
  if (err?.operationId) opts.operationId = err.operationId;
  return new HarborError((err?.code as ErrorCode | undefined) ?? 'INTERNAL', err?.message ?? `HTTP ${status}`, opts);
}

export class ApiClient {
  constructor(
    readonly baseUrl: string,
    public token: string | null,
    /** Asks the person for the password again when Harbor wants it (CONFIRM_PASSWORD); without it the refusal is shown. */
    private readonly askPassword?: (needsCode: boolean) => Promise<{ password: string; code?: string }>,
  ) {}

  private async call<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}, confirmed = false): Promise<{ status: number; body: T }> {
    const h: Record<string, string> = { accept: 'application/json', ...headers };
    if (this.token) h['authorization'] = `Bearer ${this.token}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${url}`, { method, headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (e) {
      throw new HarborError('STATE_UNAVAILABLE', `cannot reach ${this.baseUrl}: ${(e as Error).cause ? String((e as Error).cause) : (e as Error).message}`, {
        nextAction: 'Is the Harbor daemon running? Check `systemctl status harbor` or your SSH port forward.',
      });
    }
    const text = await res.text();
    if (res.status >= 400) {
      const err = apiError(res.status, text);
      if (err.code === 'CONFIRM_PASSWORD' && this.askPassword && !confirmed) {
        const { twoFactor } = await this.get<{ twoFactor: boolean }>('/v1/account/security');
        await this.call('POST', '/v1/account/confirm', await this.askPassword(twoFactor), {}, true);
        return this.call<T>(method, url, body, headers, true);
      }
      // a pipe or a script: nobody is there to type it
      if (err.code === 'CONFIRM_PASSWORD' && !this.askPassword) throw new HarborError(err.code, 'Harbor wants the password again for this', { nextAction: 'Run the same command in a terminal: it asks for the password.' });
      throw err;
    }
    return { status: res.status, body: parseJson(text) as T };
  }

  get<T>(url: string): Promise<T> {
    return this.call<T>('GET', url).then((r) => r.body);
  }
  // Raw text GET (the CA cert is PEM, not JSON).
  async getText(url: string): Promise<string> {
    const h: Record<string, string> = {};
    if (this.token) h['authorization'] = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${url}`, { method: 'GET', headers: h });
    } catch (e) {
      throw new HarborError('STATE_UNAVAILABLE', `cannot reach ${this.baseUrl}: ${(e as Error).cause ? String((e as Error).cause) : (e as Error).message}`, {
        nextAction: 'Is the Harbor daemon running? Check `systemctl status harbor` or your SSH port forward.',
      });
    }
    const text = await res.text();
    if (res.status >= 400) throw apiError(res.status, text);
    return text;
  }
  post<T>(url: string, body: unknown, headers: Record<string, string> = {}, method: 'POST' | 'PUT' | 'PATCH' = 'POST'): Promise<T> {
    return this.call<T>(method, url, body, headers).then((r) => r.body);
  }
  delete(url: string): Promise<void> {
    return this.call<void>('DELETE', url).then(() => undefined);
  }
  async healthz(): Promise<boolean> {
    try {
      const r = await fetch(`${this.baseUrl}/healthz`);
      return r.ok;
    } catch {
      return false;
    }
  }
}
