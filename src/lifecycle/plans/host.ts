import type { ApplicationService } from '../service.js';

// Issue #79: a plan is made by one function per kind, in this folder. They take the context and this: the little they
// need from the application service.
export type PlanHost = Pick<ApplicationService, 'plan' | 'instanceRow' | 'packageMeta' | 'updateFor' | 'currentRevisionsSafe' | 'refuseUntrusted' | 'needsDrive' | 'lostFolder' | 'appLogin' | 'installCandidates' | 'checkOwnFolder' | 'httpsEnabled' | 'hostCapacity' | 'tailnetAll' | 'keys'>;
