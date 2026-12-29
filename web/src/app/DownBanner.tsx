import { downText, expectedRestart } from './connection';
import type { Console } from './store';

// #62: Harbor does not answer. Everything stays on screen and usable; this says why nothing changes, and leaves by
// itself. A restart started here (or an update the daemon reported before it stopped) is named instead.
export function DownBanner({ c }: { c: Console }) {
  const updating = ['requested', 'downloading', 'installing'].includes(c.data.system?.update.applying?.state ?? '');
  const t = c.down ? downText(expectedRestart() ?? (updating ? 'update' : null)) : null;
  // the live region is always there, so a screen reader hears the change
  return (
    <div className="down-banner" role="status">
      {t && (
        <p className="notice banner">
          <strong>{t.title}</strong> <span>{t.hint}</span>
        </p>
      )}
    </div>
  );
}
