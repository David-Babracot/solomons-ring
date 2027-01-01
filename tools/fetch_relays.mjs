// Downloads the published relays of every system with the plugin's own code, as a user's PC does.
// Usage: node tools/fetch_relays.mjs <folder>   (called by tools/check_relay_release.py)

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadRelay, readPin } from '../plugin/relay-download.ts';

const folder = process.argv[2];
const pin = readPin(fileURLToPath(new URL('../relay/release.json', import.meta.url)));
for (const file of pin.files.values()) {
  try {
    writeFileSync(join(folder, file.name), await downloadRelay(file));
  } catch (e) {
    console.log(`${file.name}: ${e.problem ?? 'failed'}: ${e.message}`);
    process.exitCode = 1;
  }
}
