// Runs before every `wrangler deploy` ([build] in wrangler.toml): the privacy page must name who runs the service.
import { RELAY_OPERATOR, operatorMissing } from '../src/github/relay-privacy.ts';

const missing = operatorMissing(RELAY_OPERATOR);
if (missing.length) {
  console.error(`Not deployed: fill in RELAY_OPERATOR (${missing.join(' and ')}) in src/github/relay-privacy.ts. getharbor.app/privacy shows it.`);
  process.exit(1);
}
