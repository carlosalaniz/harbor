// Passwords everybody tries first (#61). PURE and small on purpose: the console and the daemon use the same check, no
// list is downloaded and nothing is sent anywhere. It stops the worst choices; it does not measure strength.
const WORDS = new Set(
  (
    'password passw pass passwort contrasena motdepasse senha qwerty qwertyuiop qwertz qwertzuiop azerty azertyuiop asdfgh asdfghjkl zxcvbn zxcvbnm ' +
    'qazwsx qazwsxedc abc abcd abcdef letmein welcome welcomehome iloveyou loveyou teamo admin administrator root user username guest login default changeme change changeit ' +
    'secret mysecret test testing tester temp master superman batman spiderman pokemon starwars dragon monkey football baseball basketball soccer ' +
    'princess sunshine shadow michael jennifer jessica charlie freedom whatever trustno computer internet google facebook samsung ' +
    'raspberry ubuntu debian docker server homeserver homelab harbor myharbor umbrel synology'
  ).split(' '),
);
// The letters people swap for symbols: p@ssw0rd reads as password.
const SWAPS: Record<string, string> = { '@': 'a', '4': 'a', '0': 'o', '3': 'e', '1': 'i', '!': 'i', $: 's', '5': 's' };
const ROWS = ['abcdefghijklmnopqrstuvwxyz', '01234567890123456789', 'qwertyuiopasdfghjklzxcvbnm'];

function isRun(text: string): boolean {
  const back = [...text].reverse().join('');
  return ROWS.some((r) => r.includes(text) || r.includes(back));
}

export function easyToGuess(password: string, username?: string): boolean {
  const p = password.trim().toLowerCase();
  if (new Set(p).size <= 2 || isRun(p)) return true;
  const names = username ? new Set([...WORDS, username.trim().toLowerCase()]) : WORDS;
  // a listed word, alone or with only digits and symbols around it (password1, Password123!)
  const word = (s: string) => s.replace(/^[^a-z]+|[^a-z]+$/g, '');
  const swapped = [...p].map((ch) => SWAPS[ch] ?? ch).join('');
  return names.has(p) || names.has(word(p)) || names.has(swapped) || names.has(word(swapped));
}

export const EASY_TO_GUESS = 'this password is too easy to guess: choose a longer one, for example four words that do not belong together';
