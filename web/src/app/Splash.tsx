import { Mark } from './icons';

// The first frame (#61): Harbor's mark while the first request runs, instead of a blank page. It fades in after a
// moment (styles.css), so a fast machine never flashes it.
export function Splash() {
  return (
    <main className="login-wrap splash">
      <h1 className="visually-hidden">Harbor</h1>
      <Mark size={64} />
      <p className="muted" role="status">
        Opening Harbor…
      </p>
    </main>
  );
}
