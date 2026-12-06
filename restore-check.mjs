// Restore drill from the command line: node restore-check.mjs <backup folder>
// Copies the backup to a scratch folder, opens it with the app's store and
// checks integrity, row counts and saved API keys. The backup is not changed.
import { Store } from "./store.mjs";
import { restoreDrill, listBackups } from "./backup.mjs";

const target = process.argv[2];
if (!target) {
  console.error("Usage: node restore-check.mjs <backup folder | backups directory>");
  process.exit(2);
}
const folder = listBackups(target)[0]?.path || target;
const result = await restoreDrill(folder, Store);
console.log(JSON.stringify({ folder, ...result }, null, 2));
process.exit(result.ok ? 0 : 1);
