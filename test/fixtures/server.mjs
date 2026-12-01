import { fileURLToPath } from 'node:url';
import { AgyClient } from '../../src/agy.mjs';
import { serve } from '../../src/server.mjs';
import { settingsFromEnv } from '../../src/util.mjs';

const settings = settingsFromEnv();
const fixture = fileURLToPath(new URL('./agy.mjs', import.meta.url));
await serve({ settings, agy: new AgyClient(settings, { file: process.execPath, prefix: [fixture] }) });
