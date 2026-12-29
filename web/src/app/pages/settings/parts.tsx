import type { ComponentProps } from 'react';
import { ApiError } from '../../../api';
import type { SubPage } from '../../SubPage';

// What every page of Settings hands to its SubPage: the name, the way back and the guide link (../Settings.tsx).
export type PageHead = Omit<ComponentProps<typeof SubPage>, 'children' | 'lead' | 'action'>;

export const errText = (e: unknown): string => (e instanceof ApiError ? `${e.message}${e.nextAction ? `. ${e.nextAction}` : ''}` : e instanceof Error ? e.message : String(e));

export type Said = { tone: 'ok' | 'bad'; text: string } | null;
export function Say({ said }: { said: Said }) {
  if (!said) return null;
  return (
    <p className={`said ${said.tone === 'ok' ? 'notice' : 'error'}`} role={said.tone === 'ok' ? 'status' : 'alert'}>
      {said.text}
    </p>
  );
}
