// What a build gets instead of ./api.ts (web/vite.config.ts): the design-mode fixtures are not in a released console,
// so no address or browser setting can make it show invented data (SEC-14).
export const isMockUi = (): boolean => false;
export const mockApi: Record<string, unknown> = {};
