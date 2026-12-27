export declare function installedPackages(nodeModules: string): string[];
export declare function packageNotice(dir: string): { name: string; version: string; license: string; text: string };
export declare function renderNotices(input: { daemon: string[]; web: string[]; node: string }): string;
