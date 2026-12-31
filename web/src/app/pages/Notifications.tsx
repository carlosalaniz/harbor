import { useRef } from 'react';
import type { NotificationDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { Empty, InstanceIcon } from '../components';
import { ItemList, ItemRow } from '../item-list';
import { NoteBox } from '../nav-icons';
import { noteGroups, noteIcon, severityWord } from '../notes-text';
import { NotificationActions } from '../NotificationActions';
import { whenText } from '../settings-values';
import type { Console } from '../store';
import { PickBox, PickButton, PickSaid, useUpdatePick } from '../update-pick';

// Every notification (decision 114), what is new first. Its name marks it read and opens what it is about, its buttons
// do what helps (decision 164), × deletes it; a problem that still exists comes back on the next check.
export function Notifications({ c, onOpenApp }: { c: Console; onOpenApp: (instanceId: string) => void }) {
  const n = c.data.notifications;
  const items = n?.items ?? [];
  const unread = n?.unread ?? 0;
  const kept = useRef(new Set<string>());
  for (const i of items) if (!i.read) kept.current.add(i.id);
  const { fresh, earlier } = noteGroups(items, kept.current);
  const apply = (res: NonNullable<typeof n>) => c.patchData((d) => ({ ...d, notifications: res }));
  const markRead = (id: string) => {
    // at once: the click leaves this page, and coming back quickly must not find it new again
    if (n) apply({ unread: Math.max(0, n.unread - 1), items: n.items.map((i) => (i.id === id ? { ...i, read: true } : i)) });
    return api.markNotificationRead(id).then(apply).catch(() => {});
  };
  const markAll = () =>
    api.markAllNotificationsRead().then(
      (res) => {
        kept.current.clear();
        apply(res);
      },
      () => undefined,
    );
  const dismiss = (id: string) => api.dismissNotification(id).then(apply).catch(() => {});
  const clearAll = () => api.dismissAllNotifications().then(apply).catch(() => {});
  const openItem = (item: NotificationDto) => {
    if (!item.read) void markRead(item.id);
    if (item.instanceId) onOpenApp(item.instanceId);
    else if (item.link) location.hash = item.link; // decision 122: where it is fixed
  };
  const updates = new Set(items.filter((i) => i.kind === 'update-available').map((i) => i.instanceId));
  const pick = useUpdatePick(c, c.data.instances.filter((i) => updates.has(i.id)));
  const row = (item: NotificationDto) => {
    const inst = c.data.instances.find((i) => i.id === item.instanceId);
    const word = severityWord(item.severity);
    return (
      <ItemRow
        key={item.id}
        before={inst && item.kind === 'update-available' && <PickBox c={c} pick={pick} inst={inst} />}
        icon={inst ? <InstanceIcon inst={inst} /> : <NoteBox icon={noteIcon(item.kind)} />}
        title={
          item.instanceId || item.link || !item.read ? (
            <button className="item-open" onClick={() => openItem(item)}>
              {item.title}
            </button>
          ) : (
            item.title
          )
        }
        sub={
          <>
            {word && <span className={item.severity === 'error' ? 'error-text' : 'warn'}>{word} · </span>}
            {whenText(item.createdAt)}
            {item.body && ` · ${item.body}`}
          </>
        }
      >
        <NotificationActions c={c} item={item} onOpenApp={onOpenApp} />
        <button className="btn ghost icon item-x" aria-label={`Dismiss notification: ${item.title}`} title="Dismiss" onClick={() => void dismiss(item.id)}>
          ×
        </button>
      </ItemRow>
    );
  };
  return (
    <section aria-labelledby="notif-h" className="notes">
      <header className="notes-head">
        <h1 id="notif-h">Notifications</h1>
        <div className="row wrap">
          <PickButton pick={pick} small />
          {items.length > 0 && (
            <button className="btn small" onClick={() => void clearAll()}>
              Clear all
            </button>
          )}
          <a className="btn small" href="#/settings/notifications">
            Also on my phone
          </a>
        </div>
      </header>
      {items.length === 0 && <Empty title="Nothing yet" hint="Updates, warnings and failures appear here." />}
      <PickSaid pick={pick} />
      {fresh.length > 0 && (
        <section aria-labelledby="notes-new">
          <div className="notes-group">
            <h2 id="notes-new" className="rows-title">
              New
            </h2>
            {unread > 0 && (
              <button className="btn ghost small" onClick={() => void markAll()}>
                Mark all read
              </button>
            )}
          </div>
          <ItemList label="New">{fresh.map(row)}</ItemList>
        </section>
      )}
      {earlier.length > 0 && (
        <section aria-labelledby="notes-earlier">
          <h2 id="notes-earlier" className="rows-title">
            Earlier
          </h2>
          <ItemList label="Earlier">{earlier.map(row)}</ItemList>
        </section>
      )}
      {items.length > 0 && <p className="muted small notes-foot">A problem that still exists comes back on the next check.</p>}
    </section>
  );
}
