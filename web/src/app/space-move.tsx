import { useState, type ReactNode } from 'react';
import type { SpaceDto, SpaceEffectDto } from '../../../src/contracts/api';
import { api } from '../api';
import { appLabel, Dialog } from './components';
import { asksFirst, confirmsOf, joinsNetwork } from './space-effect';
import { EffectText, SharedWarning } from './Spaces';
import type { Console } from './store';

export const spaceOf = (spaces: SpaceDto[], instanceId: string): SpaceDto | null => spaces.find((s) => s.apps.some((a) => a.instanceId === instanceId)) ?? null;

// Put an app in a space, or take it out (to = null). One space change: the server takes the app out of any other space.
// It shows at once and the next refresh confirms it. When a space shares a network or decides the connection of its
// apps, the server says first what the move does, and the operator says yes to it (decisions 210 and 359). Used by a
// drop on Home, the menu of an icon and the app window.
export function useSpaceMove(c: Console): { move: (id: string, to: string | null, after?: () => void) => void; error: string | null; question: ReactNode } {
  const { spaces, instances } = c.data;
  const [ask, setAsk] = useState<{ id: string; to: string | null; after: (() => void) | undefined; effect: SpaceEffectDto } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameOf = (id: string) => {
    const inst = instances.find((i) => i.id === id);
    return inst ? appLabel(inst, instances) : id;
  };
  // the one change that makes the move; null = nothing to do
  const changeOf = (id: string, to: string | null): { id: string; apps: string[] } | null => {
    const target = spaces.find((s) => s.id === to);
    const source = spaceOf(spaces, id);
    if (source?.id === target?.id) return null;
    const ids = (s: SpaceDto) => s.apps.map((a) => a.instanceId).filter((a) => a !== id);
    return target ? { id: target.id, apps: [...ids(target), id] } : { id: source!.id, apps: ids(source!) };
  };
  const failed = (id: string) => (e: Error) => setError(`${nameOf(id)} did not move: ${e.message}`);
  const apply = (id: string, to: string | null, effect: SpaceEffectDto | null, after?: () => void) => {
    const change = changeOf(id, to);
    const name = nameOf(id);
    setError(null);
    after?.();
    if (!change) return;
    c.patchData((d) => ({
      ...d,
      spaces: d.spaces.map((s) => {
        const apps = s.apps.filter((a) => a.instanceId !== id);
        return s.id === to ? { ...s, apps: [...apps, { instanceId: id, name, addresses: [] }] } : { ...s, apps };
      }),
    }));
    void api
      .updateSpace(change.id, { apps: change.apps, ...(effect ? confirmsOf(effect) : {}) })
      .catch(failed(id))
      .finally(() => void c.refresh());
  };
  const decides = (s: SpaceDto | null | undefined) => Boolean(s && (s.internet || s.tailnet));
  const move = (id: string, to: string | null, after?: () => void) => {
    const change = changeOf(id, to);
    const target = spaces.find((s) => s.id === to);
    if (!change || !(target?.shared || decides(target) || decides(spaceOf(spaces, id)))) return apply(id, to, null, after);
    setError(null);
    api
      .previewSpace(change)
      .then((effect) => (asksFirst(effect) ? setAsk({ id, to, after, effect }) : apply(id, to, effect, after)))
      .catch(failed(id));
  };
  const target = ask && spaces.find((s) => s.id === ask.to);
  const source = ask && spaceOf(spaces, ask.id);
  const app = ask ? nameOf(ask.id) : '';
  return {
    move,
    error,
    question: ask ? (
      <Dialog title={target ? `Move ${app} into ${target.name}?` : `Take ${app} out of ${source?.name ?? 'its space'}?`} onClose={() => setAsk(null)}>
        <div className="stack">
          {joinsNetwork(ask.effect) && target && (
            <>
              <p>
                {target.name} shares a network{target.apps.length ? ` with ${target.apps.map((a) => nameOf(a.instanceId)).join(', ')}` : ''}. {app} joins it now{ask.effect.apps.some((a) => a.restarts) ? '.' : ', without a restart.'}
              </p>
              <div className="card warn-box" role="note">
                <SharedWarning />
              </div>
            </>
          )}
          <EffectText c={c} effect={ask.effect} />
          <div className="row end">
            <button type="button" className="btn" onClick={() => setAsk(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                setAsk(null);
                apply(ask.id, ask.to, ask.effect, ask.after);
              }}
            >
              {target ? `Move into ${target.name}` : `Take out ${app}`}
            </button>
          </div>
        </div>
      </Dialog>
    ) : null,
  };
}
