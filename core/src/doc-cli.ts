// Command line of the document tool.
// Usage: node --disable-warning=ExperimentalWarning core/src/doc-cli.ts <file.md> [--out <file>] [--force]
// The target language is the running core's language.

import { coreLanguage, coreTranslator, ensureCore } from './client.ts';
import { config } from './config.ts';
import { summary, translateDocument } from './doc.ts';
import { profileFor } from './languages/index.ts';

const args = process.argv.slice(2);
const force = args.includes('--force');
const outAt = args.indexOf('--out');
const out = outAt >= 0 ? args[outAt + 1] : undefined;
const files = args.filter((a, i) => !a.startsWith('--') && (outAt < 0 || i !== outAt + 1));
if (files.length === 0) {
  console.error('usage: doc-cli.ts <file.md> [--out <file>] [--force]');
  process.exit(2);
}
try {
  await ensureCore();
  const code = await coreLanguage();
  if (code !== config.language) {
    console.error(`note: the running core translates into "${code}", the settings file says "${config.language}"; restart the core to use the settings`);
  }
  const lang = profileFor(code);
  for (const f of files) {
    const t0 = Date.now();
    const r = await translateDocument(f, coreTranslator(code), lang, { out, force });
    console.log(`${summary(r, lang)} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
