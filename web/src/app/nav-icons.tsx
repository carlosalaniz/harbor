import type { ReactNode } from 'react';
import type { NoteIcon } from './notes-text';
import type { MenuId } from './places';

// The icon of each page in the menu, and of its results in the search box; names and order: places.ts.
const draw = (width: number, children: ReactNode) => (
  <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
export const NAV_ICON: Record<MenuId, (active: boolean) => ReactNode> = {
  home: (active) =>
    draw(
      active ? 2 : 1.6,
      <>
        <path d="M3.5 10.5 10 4l6.5 6.5" />
        <path d="M5.5 9.5V16h9V9.5" />
      </>,
    ),
  store: (active) =>
    draw(
      active ? 2 : 1.6,
      <>
        <rect x="3.5" y="3.5" width="5.5" height="5.5" rx="1.5" />
        <rect x="11" y="3.5" width="5.5" height="5.5" rx="1.5" />
        <rect x="3.5" y="11" width="5.5" height="5.5" rx="1.5" />
        <rect x="11" y="11" width="5.5" height="5.5" rx="1.5" />
      </>,
    ),
  publishing: (active) =>
    draw(
      active ? 2 : 1.6,
      <>
        <circle cx="10" cy="10" r="6.5" />
        <path d="M3.5 10h13M10 3.5c-4.5 4.2-4.5 8.8 0 13 4.5-4.2 4.5-8.8 0-13Z" />
      </>,
    ),
  notifications: (active) =>
    draw(
      active ? 2 : 1.6,
      <>
        <path d="M10 3.5c-3 0-4.8 2-4.8 5v2.6L3.8 13h12.4l-1.4-1.9V8.5c0-3-1.8-5-4.8-5Z" />
        <path d="M8.3 15.5c.3 1 1 1.5 1.7 1.5s1.4-.5 1.7-1.5" />
      </>,
    ),
  settings: (active) =>
    draw(
      active ? 2 : 1.6,
      <>
        <path d="M3.5 7h7.2M14.3 7h2.2M3.5 13h2.2M9.3 13h7.2" />
        <path d="M12.5 5.2v3.6M7.5 11.2v3.6" />
      </>,
    ),
};

export const SearchIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" aria-hidden="true">
    <circle cx="9" cy="9" r="5.5" />
    <path d="m13.5 13.5 3 3" />
  </svg>
);

// What a notification is about, when it is not about one app.
const NOTE_ICON: Record<NoteIcon, ReactNode> = {
  update: <path d="M10 13.5v-9M6.3 8 10 4.3 13.7 8M4 16.5h12" />,
  disk: (
    <>
      <rect x="3" y="5.5" width="14" height="9" rx="2" />
      <path d="M6 11.5h4M14 11.5h.01" />
    </>
  ),
  backup: (
    <>
      <path d="M4.2 10a5.8 5.8 0 1 0 1.9-4.3L4 7.5" />
      <path d="M4 4v3.5h3.5M10 7v3.3l2.2 1.3" />
    </>
  ),
  reach: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M3.5 10h13M10 3.5c-4.5 4.2-4.5 8.8 0 13 4.5-4.2 4.5-8.8 0-13Z" />
    </>
  ),
  lock: (
    <>
      <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
      <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
    </>
  ),
  shield: <path d="M10 3.2 4.5 5.3v4.2c0 3.3 2.3 6 5.5 7.3 3.2-1.3 5.5-4 5.5-7.3V5.3L10 3.2Z" />,
  bell: (
    <>
      <path d="M10 3.5c-3 0-4.8 2-4.8 5v2.6L3.8 13h12.4l-1.4-1.9V8.5c0-3-1.8-5-4.8-5Z" />
      <path d="M8.3 15.5c.3 1 1 1.5 1.7 1.5s1.4-.5 1.7-1.5" />
    </>
  ),
};
export function IconBox({ children, size = 44 }: { children: ReactNode; size?: 34 | 44 }) {
  return (
    <span className={`icon-box ${size === 34 ? 'small' : ''}`} aria-hidden="true">
      {children}
    </span>
  );
}
export const NoteBox = ({ icon, size = 44 }: { icon: NoteIcon; size?: 34 | 44 }) => (
  <IconBox size={size}>
    <svg viewBox="0 0 20 20" width={size / 2} height={size / 2} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      {NOTE_ICON[icon]}
    </svg>
  </IconBox>
);
