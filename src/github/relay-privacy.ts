// The privacy page of getharbor.app (#68). It says only what relay-handler.ts and relay/src/worker.ts do: change them together.
// No imports: relay/check.mjs loads this file with plain Node before a deploy.

/** Who runs getharbor.app. THE MAINTAINER FILLS THESE IN; `wrangler deploy` refuses (relay/check.mjs) until then. */
export const RELAY_OPERATOR = {
  name: 'TODO-OPERATOR-NAME',
  contact: 'TODO-OPERATOR-CONTACT', // an email address people can write to
};

/** What is still a placeholder (or not an email address), in words; empty = ready to deploy. */
export function operatorMissing(o: { name: string; contact: string }): string[] {
  return [...(!o.name.trim() || o.name.includes('TODO') ? ['name'] : []), ...(o.contact.includes('TODO') || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(o.contact) ? ['contact'] : [])];
}

// Plain HTML; `esc` escapes the two operator values.
export function privacyHtml(o: { name: string; contact: string }, esc: (s: string) => string): string {
  return `<h1>Privacy</h1>
<p>getharbor.app finishes GitHub sign-ins for Harbor, the app manager you run yourself. It does nothing else.</p>
<h2>What it receives</h2>
<ul>
<li><strong>From your Harbor:</strong> a random number, a public key made for this one sign-in, and the address you opened your Harbor at.</li>
<li><strong>From GitHub, through your browser:</strong> a one-time code. When you press Connect, this service sends the code to GitHub and gets the key that lets your Harbor read the repositories you chose. It locks that key so that only your Harbor can open it, and keeps only the locked copy.</li>
</ul>
<h2>How long it keeps it</h2>
<p>Until your Harbor collects the result, and at most about 16 minutes. Then it is deleted. Cloudflare's storage can bring deleted data back for up to 30 days; this service never does that, and the key in it stays locked.</p>
<h2>What it does not do</h2>
<ul>
<li>It keeps no log of requests.</li>
<li>Its pages set no cookies, run no scripts and load nothing from other sites.</li>
</ul>
<h2>Who else is involved</h2>
<ul>
<li><strong>GitHub</strong> knows that you signed in and which repositories you chose.</li>
<li><strong>Cloudflare</strong> runs this service. It sees the network address (IP) of your browser and your Harbor. The service uses that address to limit how many sign-ins one network can start in a minute.</li>
</ul>
<h2>Your choices</h2>
<ul>
<li>Sign in without this service: Harbor can give you a code to type at github.com instead.</li>
<li>End the access: remove the account in Harbor, and remove Harbor App Manager in your GitHub settings, under Applications.</li>
</ul>
<h2>Who runs it</h2>
<p>${esc(o.name)}. Questions: <a href="mailto:${esc(o.contact)}">${esc(o.contact)}</a></p>`;
}
