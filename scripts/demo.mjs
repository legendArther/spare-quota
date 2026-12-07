// npm run demo: seeded example tasks, a one-click demo account, and its own database (demo.db).
// Local testing only: DEMO=1 is ignored when NODE_ENV=production or PUBLIC_URL is https.
// To click through the GitHub/Google flow against a fake provider, use `npm run demo:oauth`.
import { fileURLToPath } from 'node:url';

process.env.DEMO = '1';
process.env.DB_PATH ||= fileURLToPath(new URL('../demo.db', import.meta.url));
await import('../server.js');
