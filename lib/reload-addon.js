#!/usr/bin/env node

import { ExtensionReloader } from './rdp-client.js';

const FIREFOX_HOST = process.env.FIREFOX_HOST || 'localhost';
const FIREFOX_PORT = parseInt(process.env.FIREFOX_PORT || '6005');
const ADDON_ID = process.env.ADDON_ID || process.argv[2];

if (!ADDON_ID) {
  console.error('Usage: node reload-addon.js <addon-id>');
  console.error('Or set ADDON_ID environment variable');
  process.exit(1);
}

const reloader = new ExtensionReloader(FIREFOX_PORT, FIREFOX_HOST);

try {
  await reloader.connect();
  await reloader.reloadAddon(ADDON_ID);
} catch (error) {
  console.error(error.message);
  process.exit(1);
} finally {
  reloader.disconnect();
}
