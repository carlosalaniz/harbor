import { useState, type ReactNode } from 'react';
import type { SpaceDto } from '../../../src/contracts/api';
import { api } from '../api';
import { SharedMoveDialog } from './home/Folder';
import type { Console } from './store';

export const spaceOf = (spaces: SpaceDto[], instanceId: string): SpaceDto | null => spaces.find((s) => s.apps.some((a) => a.instanceId === instanceId)) ?? null;

// Put an app in a space, or take it out (to = null). One space change: the server takes the app out of any other space.
// It shows at once and the next refresh confirms it. A space with a shared network asks first (decision 210). Used by
// a drop on Home, the menu of an icon and the app window.
export function useSpaceMove(c: Console): { move: (id: string, to: string | null, after?: () => void) => void; error: string | null; question: ReactNode } {
  const { spaces, instances } = c.data;
  const [ask, setAsk] = useState<{ id: string; to: string; after: (() => void) | undefined } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameOf = (id: string) => instances.find((i) => i.id === id)?.name ?? id;
  const apply = (id: string, to: string | null, after?: () => void) => {
    const target = spaces.find((s) => s.id === to);
    const source = spaceOf(spaces, id);
    const name = nameOf(id);
    setError(null);
    after?.();
    if (source?.id === (target?.id ?? undefined)) return;
    c.patchData((d) => ({
      ...d,
      spaces: d.spaces.map((s) => {
        const apps = s.apps.filter((a) => a.instanceId !== id);
        return s.id === to ? { ...s, apps: [...apps, { instanceId: id, name, addresses: [] }] } : { ...s, apps };
      }),
    }));
    const ids = (s: SpaceDto) => s.apps.map((a) => a.instanceId).filter((a) => a !== id);
    const change = target ? api.updateSpace(target.id, { apps: [...ids(target), id] }) : source ? api.updateSpace(source.id, { apps: ids(source) }) : null;
    void change?.catch((e: Error) => setError(`${name} did not move: ${e.message}`)).finally(() => void c.refresh());
  };
  const shared = ask && spaces.find((s) => s.id === ask.to);
  return {
    move: (id, to, after) => (to !== null && spaces.find((s) => s.id === to)?.shared && spaceOf(spaces, id)?.id !== to ? setAsk({ id, to, after }) : apply(id, to, after)),
    error,
    question:
      ask && shared ? (
        <SharedMoveDialog
          app={nameOf(ask.id)}
          space={shared}
          onCancel={() => setAsk(null)}
          onConfirm={() => {
            setAsk(null);
            apply(ask.id, ask.to, ask.after);
          }}
        />
      ) : null,
  };
}
