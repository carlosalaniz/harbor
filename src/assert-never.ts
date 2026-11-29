// Exhaustive switches over unions Harbor owns end with `default: return assertNever(x, 'what x is')` (issue #13):
// a new member that a switch forgets is a type error, and a value outside the union at run time (a row written by a
// newer Harbor, a cast that lied) throws instead of falling through to a quiet "nothing to do".
// No imports: the console (web/) imports this same file.
export function assertNever(value: never, context: string): never {
  let shown: string;
  try {
    shown = JSON.stringify(value) ?? String(value);
  } catch {
    shown = String(value);
  }
  throw new Error(`unhandled ${context}: ${shown}`);
}
