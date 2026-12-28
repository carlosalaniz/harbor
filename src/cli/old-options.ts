// Options that were renamed keep working, with a hint.

/** `tools bind <tool> --url X` was documented but never worked: --url is Harbor's own address on every command (PATH-21). */
export function renameOldOptions(args: string[], hint: (text: string) => void = (t) => process.stderr.write(t)): string[] {
  const bind = args.findIndex((a, i) => a === 'bind' && args[i - 1] === 'tools');
  if (bind < 0 || args.some((a) => a === '--address' || a.startsWith('--address='))) return args;
  const at = args.findIndex((a, i) => i > bind && (a === '--url' || a.startsWith('--url=')));
  if (at < 0) return args;
  hint('Note: for `harbor tools bind` the option is now --address (--url is the address of Harbor itself).\n');
  return args.map((a, i) => (i === at ? a.replace('--url', '--address') : a));
}
