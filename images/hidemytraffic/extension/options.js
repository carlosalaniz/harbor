/* global HMT, chrome, document */
const ext = chrome;
const $ = (id) => document.getElementById(id);

async function load() {
  const s = await ext.storage.local.get(['proxy', 'username', 'password']);
  $('proxy').value = s.proxy ?? '';
  $('username').value = s.username ?? '';
  $('password').value = s.password ?? '';
  const allowed = await ext.extension.isAllowedIncognitoAccess();
  ext.runtime.sendMessage({ type: 'hmt-banner', incognito: true }, (b) => {
    void ext.runtime.lastError;
    const st = $('state');
    if (!allowed) {
      st.className = 'state bad';
      st.textContent = 'Unprotected: allow this extension in private / incognito windows.';
    } else if (b) {
      st.className = 'state bad';
      st.textContent = `${b.text}: ${b.detail}`;
    } else {
      st.className = 'state ok';
      st.textContent = 'Protected: private windows go through HideMyTraffic.';
    }
  });
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const p = HMT.parseProxy($('proxy').value);
  if (!p) {
    $('msg').textContent = 'The address must look like http://harbor.local:18080';
    return;
  }
  await ext.storage.local.set({ proxy: p.origin, username: $('username').value.trim(), password: $('password').value });
  $('msg').textContent = 'Saved.';
  setTimeout(load, 1500);
});

$('clear').addEventListener('click', async () => {
  await ext.storage.local.remove(['proxy', 'username', 'password']);
  $('msg').textContent = 'Forgotten.';
  load();
});

load();
