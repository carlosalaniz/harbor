// Stable error codes (TDD section 7) with HTTP mapping and CLI exit categories.

export type ErrorCode =
  | 'INVALID_PACKAGE'
  | 'UNSUPPORTED_CAPABILITY'
  | 'NAME_CONFLICT'
  | 'PORT_CONFLICT'
  | 'STATE_CHANGED'
  | 'PLAN_EXPIRED'
  | 'PLAN_STALE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OWNERSHIP_CONFLICT'
  | 'DATA_MISSING'
  | 'SECRET_MISSING'
  | 'PERMISSION_REQUIRED'
  | 'SPACE_DECIDES'
  | 'UNTRUSTED_SOURCE'
  | 'SOURCE_REFUSED'
  | 'KERNEL_MODULE_MISSING'
  | 'SETTING_INVALID'
  | 'READINESS_TIMEOUT'
  | 'DOCKER_UNAVAILABLE'
  | 'STATE_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'MALFORMED_JSON'
  | 'UNAUTHENTICATED'
  | 'TOTP_REQUIRED'
  | 'CONFIRM_PASSWORD'
  | 'TOKEN_NOT_ALLOWED'
  | 'FORBIDDEN_ORIGIN'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INVALID_STATE'
  | 'MACHINE_KEY_LOCKED'
  | 'HOST_KEY_UNCONFIRMED'
  | 'BUSY'
  | 'NOT_CANCELLABLE'
  | 'REVIEW_NEEDED'
  | 'CANCELLED'
  | 'OPERATION_FAILED'
  | 'INTERNAL';

const HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_PACKAGE: 422,
  UNSUPPORTED_CAPABILITY: 422,
  INVALID_REQUEST: 422,
  MALFORMED_JSON: 400,
  NAME_CONFLICT: 409,
  PORT_CONFLICT: 409,
  STATE_CHANGED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  OWNERSHIP_CONFLICT: 409,
  INVALID_STATE: 409,
  MACHINE_KEY_LOCKED: 409,
  HOST_KEY_UNCONFIRMED: 409,
  BUSY: 409,
  NOT_CANCELLABLE: 409,
  REVIEW_NEEDED: 409,
  CANCELLED: 409,
  DATA_MISSING: 409,
  SECRET_MISSING: 409,
  PERMISSION_REQUIRED: 409,
  SPACE_DECIDES: 409,
  UNTRUSTED_SOURCE: 403,
  // 422, not 401/403: the console logs out on 401, and this is the repository refusing, not Harbor
  SOURCE_REFUSED: 422,
  KERNEL_MODULE_MISSING: 409,
  SETTING_INVALID: 400,
  PLAN_EXPIRED: 410,
  PLAN_STALE: 409,
  READINESS_TIMEOUT: 409,
  DOCKER_UNAVAILABLE: 503,
  STATE_UNAVAILABLE: 503,
  UNAUTHENTICATED: 401,
  TOTP_REQUIRED: 401,
  // 403, not 401: the session is fine, this action asks for the password again
  CONFIRM_PASSWORD: 403,
  TOKEN_NOT_ALLOWED: 403,
  FORBIDDEN_ORIGIN: 403,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  OPERATION_FAILED: 500,
  INTERNAL: 500,
};

export const ERROR_CODES = Object.keys(HTTP_STATUS) as ErrorCode[];

// CLI exit categories: 0 success, 1 operation failure, 2 invalid request,
// 3 conflict/action required, 4 dependency unavailable, 5 authentication.
const EXIT_CODE: Record<ErrorCode, number> = {
  INVALID_PACKAGE: 2,
  UNSUPPORTED_CAPABILITY: 2,
  INVALID_REQUEST: 2,
  MALFORMED_JSON: 2,
  NOT_FOUND: 2,
  NAME_CONFLICT: 3,
  PORT_CONFLICT: 3,
  STATE_CHANGED: 3,
  IDEMPOTENCY_CONFLICT: 3,
  OWNERSHIP_CONFLICT: 3,
  INVALID_STATE: 3,
  MACHINE_KEY_LOCKED: 3,
  HOST_KEY_UNCONFIRMED: 3,
  BUSY: 3,
  NOT_CANCELLABLE: 3,
  REVIEW_NEEDED: 3,
  CANCELLED: 3,
  DATA_MISSING: 3,
  SECRET_MISSING: 3,
  PERMISSION_REQUIRED: 3,
  SPACE_DECIDES: 3,
  UNTRUSTED_SOURCE: 3,
  SOURCE_REFUSED: 5,
  KERNEL_MODULE_MISSING: 4,
  SETTING_INVALID: 2,
  PLAN_EXPIRED: 3,
  PLAN_STALE: 3,
  READINESS_TIMEOUT: 1,
  OPERATION_FAILED: 1,
  DOCKER_UNAVAILABLE: 4,
  STATE_UNAVAILABLE: 4,
  UNAUTHENTICATED: 5,
  TOTP_REQUIRED: 5,
  CONFIRM_PASSWORD: 5,
  TOKEN_NOT_ALLOWED: 5,
  FORBIDDEN_ORIGIN: 5,
  RATE_LIMITED: 5,
  INTERNAL: 1,
};

// Issue #18: what code branches on when one error code covers several cases. The message is for people and may be
// reworded; the reason is the contract (also across HTTP: the API error body carries it, and the CLI reads it).
export const ERROR_REASONS = [
  'rolled-back', // an update failed and Harbor put the previous revision back (it runs)
  'needs-harbor', // the package declares a newer release.minHarbor than this Harbor
  'folder-missing', // a host folder given for an app does not exist
  'checksum-mismatch', // a downloaded catalog archive does not match its catalog.json
  'home-locked', // the app's encrypted home is locked (its passphrase, or a login, opens it)
  'database-damaged', // harbor.db is broken or gone; `harbor recovery restore-copy` puts a daily copy back
  'disk-full', // a write failed because the disk is full
] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];
export function isErrorReason(v: unknown): v is ErrorReason {
  return typeof v === 'string' && (ERROR_REASONS as readonly string[]).includes(v);
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string; nextAction: string; operationId?: string; planId?: string; details?: string[]; reason?: ErrorReason };
}

export class HarborError extends Error {
  readonly code: ErrorCode;
  readonly nextAction: string;
  readonly details: string[];
  readonly operationId: string | undefined;
  readonly planId: string | undefined; // the CLI: a plan of a token that waits for a person
  readonly reason: ErrorReason | undefined;

  constructor(code: ErrorCode, message: string, opts: { nextAction?: string; details?: string[]; operationId?: string; planId?: string; reason?: ErrorReason } = {}) {
    super(message);
    this.name = 'HarborError';
    this.code = code;
    this.nextAction = opts.nextAction ?? defaultNextAction(code);
    this.details = opts.details ?? [];
    this.operationId = opts.operationId;
    this.planId = opts.planId;
    this.reason = opts.reason;
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }

  get exitCode(): number {
    return EXIT_CODE[this.code];
  }

  toBody(): ErrorBody {
    const error: ErrorBody['error'] = { code: this.code, message: this.message, nextAction: this.nextAction };
    if (this.operationId) error.operationId = this.operationId;
    if (this.planId) error.planId = this.planId;
    if (this.details.length) error.details = this.details;
    if (this.reason) error.reason = this.reason;
    return { error };
  }

  static is(err: unknown, code?: ErrorCode): err is HarborError {
    return err instanceof HarborError && (code === undefined || err.code === code);
  }
}

function defaultNextAction(code: ErrorCode): string {
  switch (code) {
    case 'INVALID_PACKAGE': return 'Fix the package files; nothing was changed.';
    case 'UNSUPPORTED_CAPABILITY': return 'Remove the unsupported Compose/manifest feature from the package.';
    case 'NAME_CONFLICT': return 'Choose a different instance name and create a new plan.';
    case 'PORT_CONFLICT': return 'Free the port or wait for the other operation, then create a new plan.';
    case 'STATE_CHANGED': return 'The instance changed since planning; create a new plan.';
    case 'PLAN_EXPIRED': return 'The plan expired; create a new plan and submit it.';
    case 'PLAN_STALE': return 'The app catalog changed since this plan was made. Review the plan again.';
    case 'IDEMPOTENCY_CONFLICT': return 'Use a new idempotency key for a different request.';
    case 'OWNERSHIP_CONFLICT': return 'A resource with this name is not owned by this installation; inspect it manually.';
    case 'DATA_MISSING': return 'Retained data is missing or replaced; investigate before continuing. Nothing was recreated.';
    case 'SECRET_MISSING': return 'A retained secret file is missing; restore it from your own backup. Nothing was regenerated.';
    case 'PERMISSION_REQUIRED': return 'Review the permissions the plan lists and approve with them accepted.';
    case 'SPACE_DECIDES': return 'Change it on the space, set the space to Each app chooses, or take the app out of the space.';
    case 'UNTRUSTED_SOURCE': return 'Install it from the official app catalog, or turn on developer mode (Settings → Developer mode) if you trust where this package comes from.';
    case 'SOURCE_REFUSED': return 'Give Harbor an access token that can read this repository (harbor sources token <app> --token-stdin; API: token), then check again.';
    case 'KERNEL_MODULE_MISSING': return 'Install the kernel module package for the running kernel (sudo apt install linux-modules-extra-$(uname -r)), then try again.';
    case 'SETTING_INVALID': return "Choose a value the setting allows (the app's Options and `harbor settings <app>` list each one).";
    case 'READINESS_TIMEOUT': return 'The first start can be slow: wait a few minutes. If it keeps failing, its log says why (Settings → Logs).';
    case 'DOCKER_UNAVAILABLE': return 'Start Docker Engine and retry.';
    case 'STATE_UNAVAILABLE': return 'See why: sudo journalctl -u harbor -n 50. Harbor never replaces its database on its own.';
    case 'MALFORMED_JSON': return 'Send a valid JSON body.';
    case 'INVALID_REQUEST': return 'Correct the request and retry.';
    case 'TOTP_REQUIRED': return 'Enter the 6-digit code from your authenticator app.';
    case 'CONFIRM_PASSWORD': return 'Type your password (POST /v1/account/confirm), then try again within ten minutes.';
    case 'TOKEN_NOT_ALLOWED': return 'Use a token that has this right, or ask a person to do it in Harbor.';
    case 'UNAUTHENTICATED': return 'Log in and retry.';
    case 'FORBIDDEN_ORIGIN': return 'Use the configured local origin.';
    case 'NOT_FOUND': return 'Check the identifier.';
    case 'RATE_LIMITED': return 'Wait and retry.';
    case 'INVALID_STATE': return 'The instance is not in a state that allows this operation.';
    case 'MACHINE_KEY_LOCKED': return 'Type your password once to unlock this machine\'s key (harbor account unlock), then retry.';
    case 'HOST_KEY_UNCONFIRMED': return 'Compare the server key fingerprint with the one the server itself shows, then confirm it.';
    case 'BUSY': return 'Wait for the running operation to finish.';
    case 'NOT_CANCELLABLE': return 'Only a waiting item can be cancelled; let it finish (harbor queue shows it).';
    case 'REVIEW_NEEDED': return 'Open the app and choose the action again to review it.';
    case 'CANCELLED': return 'Nothing was changed; queue it again if you still want it.';
    case 'OPERATION_FAILED': return 'Inspect the operation events and the instance.';
    case 'INTERNAL': return 'Check the daemon log.';
  }
}

// Decision 183: a plan-time refusal only a person can resolve (a passphrase to type, a key to unlock, a permission to
// accept, a value to give). A queued action planned at its turn that hits one stops as "needs your review"
// (REVIEW_NEEDED) instead of failing with it.
export function personCanResolve<E extends HarborError>(e: E): E {
  return Object.assign(e, { personCanResolve: true });
}
export function needsReview(e: unknown): boolean {
  if (!(e instanceof HarborError)) return false;
  if ((e as { personCanResolve?: boolean }).personCanResolve === true) return true;
  return e.code === 'REVIEW_NEEDED' || e.code === 'SECRET_MISSING' || e.code === 'PERMISSION_REQUIRED' || e.code === 'UNTRUSTED_SOURCE' || e.code === 'MACHINE_KEY_LOCKED' || e.code === 'SETTING_INVALID';
}
