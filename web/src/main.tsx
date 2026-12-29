import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ConfirmPassword } from './app/confirm-password';
import { GITHUB_DONE_HASH, GithubDone } from './app/github-done';
import { moveToHttpsIfTrusted } from './app/https';
import { Splash } from './app/Splash';
import './styles.css';
import './styles/rows.css';
import './styles/space.css';
import './styles/settings.css';
import './styles/settings-b.css';
import './styles/access.css';
import './styles/store.css';
import './styles/shell.css';

const root = createRoot(document.getElementById('root')!);
// decision 226: the tab that comes back from GitHub needs no login and must stay on the address it came to
if (window.location.hash === GITHUB_DONE_HASH) root.render(<GithubDone />);
// decision 164: a trusted https address wins over plain http (escape hatch: ?skiphttps)
else {
  root.render(<Splash />); // the check below can take seconds on a slow network
  void moveToHttpsIfTrusted().then((leaving) => {
    if (leaving) return;
    root.render(
      <StrictMode>
        <App />
        <ConfirmPassword />
      </StrictMode>,
    );
  });
}
