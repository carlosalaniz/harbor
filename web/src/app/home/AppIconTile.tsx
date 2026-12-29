import { useEffect, useState } from 'react';
import type { InstanceSummary, OperationDto, WidgetDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { InstanceIcon, appLabel, copyName, openUrl } from '../components';
import { fmtBytes, plainStatus, updateLine } from '../format';
import { tileWord } from '../home-text';
import { ArrowUpIcon, EllipsisIcon } from '../icons';
import { tileStatus } from '../queue';
import type { Reorder } from '../reorder';

// One app on Home, in a folder or in the folded lists. An app that runs well shows its name only; any other state is
// written under it.
export function AppIconTile({ inst, op = null, all = [], onDetails, reorder }: { inst: InstanceSummary; op?: OperationDto | null; all?: InstanceSummary[]; onDetails: () => void; reorder?: Reorder }) {
  const url = openUrl(inst);
  const arranging = reorder?.arranging ?? false;
  const canOpen = inst.installState === 'installed' && inst.runtime === 'running' && url && !arranging;
  // decision 183: the app's own operation first ("Updating…", "Waiting…"), then its plain state
  const status = op ? tileStatus(op) : plainStatus(inst);
  const word = tileWord(status.label);
  // decision 170: with several copies of one app, each tile names its copy on a line of its own
  const copy = copyName(inst, all);
  const label = copy ? inst.packageName : appLabel(inst);
  const fullLabel = copy ? `${label} · ${copy}` : label;
  // what a screen reader says starts with what the tile shows (#61)
  const spoken = (does: string) => `${[label, copy, word].filter(Boolean).join(', ')}: ${does} ${inst.name}`;
  const usageText = inst.usage ? ` · CPU ${inst.usage.cpuPercent}% · ${fmtBytes(inst.usage.memoryBytes)}` : '';
  const tp = reorder?.tileProps(inst.id);
  const guard = (e: React.MouseEvent) => {
    if (reorder?.suppressClick(inst.id) || arranging) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const face = (
    <>
      <InstanceIcon inst={inst} size={64} />
      <span className="icon-label">{label}</span>{' '}
      {copy && <span className="icon-copy">{copy}</span>}
      {word === 'Running' ? (
        <span className="visually-hidden">{word}</span>
      ) : (
        <span className="icon-status">
          <span className={`dot tone-${status.tone}`} aria-hidden="true" /> {word}
        </span>
      )}
    </>
  );
  return (
    <li
      ref={tp?.ref}
      className={`icon-tile instance ${inst.installState} tone-${status.tone} ${op ? 'busy' : ''} ${reorder?.dragging === inst.id ? 'dragging' : ''}`}
      aria-busy={inst.installState === 'installing' || Boolean(op)}
      onPointerDown={tp?.onPointerDown}
      onKeyDown={tp?.onKeyDown}
      style={tp?.style}
      data-instance={inst.name}
    >
      {canOpen ? (
        <a className="icon-btn" href={url} target="_blank" rel="noopener noreferrer" aria-label={spoken('open')} title={`${fullLabel} — ${status.label}${usageText}`} onClick={guard} draggable={false}>
          {face}
        </a>
      ) : (
        <button className="icon-btn" onClick={(e) => (arranging || reorder?.suppressClick(inst.id) ? guard(e) : onDetails())} aria-label={spoken(arranging ? 'move' : 'manage')} title={`${fullLabel} — ${status.label}${usageText}`}>
          {face}
        </button>
      )}
      {!arranging && (
        <button className="btn ghost icon more" onClick={onDetails} aria-label={`Details of ${inst.name}`} title="Details and actions">
          <EllipsisIcon />
        </button>
      )}
      <WidgetLine inst={inst} />
      {inst.updateAvailable && !arranging && (
        <span className="update-dot" title={`Update available: ${updateLine(inst, inst.updateAvailable)}`} aria-label={`Update available for ${inst.name}`}>
          <ArrowUpIcon />
        </span>
      )}
    </li>
  );
}

// Home widget (decision 81): one line of live data under the icon, only when the app declares
// a widget and the proxied JSON parses. Malformed data hides the line — never an error.
function WidgetLine({ inst }: { inst: InstanceSummary }) {
  const [w, setW] = useState<WidgetDto | null | undefined>(undefined);
  useEffect(() => {
    if (inst.installState !== 'installed' || inst.runtime !== 'running') {
      setW(undefined);
      return;
    }
    let live = true;
    const load = () => {
      void api
        .widget(inst.id)
        .then((v) => live && setW(v))
        .catch(() => live && setW(null));
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [inst.id, inst.installState, inst.runtime]);
  if (!w) return null;
  const text = w.kind === 'metrics' ? w.items.map((x) => (x.unit ? `${x.label} ${x.value}${x.unit}` : `${x.label} ${x.value}`)).join(' · ') : w.items.map((x) => x.title).join(' · ');
  if (!text) return null;
  return (
    <span className="icon-widget" title={text}>
      {text}
    </span>
  );
}
