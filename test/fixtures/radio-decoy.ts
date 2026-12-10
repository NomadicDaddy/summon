// A decoy provider for the launch-check tests (stand-in plan r4, Roger #92239 and #92257): compiled
// and placed where a real claude or codex could be. If it ever runs, it leaves ran.txt beside itself.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

writeFileSync(join(dirname(process.execPath), 'ran.txt'), process.argv.join(' '));
