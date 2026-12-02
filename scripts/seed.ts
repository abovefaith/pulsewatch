/**
 * Adds a few demo monitors so the dashboard has something to show.
 * Usage: npm run seed   (reads DATABASE_PATH from .env, like the server)
 */
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { seedDemoMonitors } from '../src/demo.ts';
import { MonitorRepository } from '../src/repositories/monitors.ts';

const config = loadConfig();
const db = openDatabase(config.DATABASE_PATH);
const added = seedDemoMonitors(new MonitorRepository(db));
db.close();

console.log(`Seeded ${added} monitor(s) into ${config.DATABASE_PATH}`);
