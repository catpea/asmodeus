#!/usr/bin/env node

/**
 * Asmodeus - Zero-dependency Firefox addon development tool
 * Hot reload your addons without npm supply chain risks
 */

import { spawn } from 'child_process';
import { watch } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { ExtensionReloader } from '../lib/rdp-client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Configuration
const CONFIG = {
  firefoxBinary: process.env.FIREFOX_BINARY || 'firefox',
  rdpPort: parseInt(process.env.RDP_PORT || '6005'),
  rdpHost: process.env.RDP_HOST || 'localhost',
  profile: process.env.FIREFOX_PROFILE || null,
  addonPath: process.cwd(), // Current working directory
  debounceMs: 500,
  watchIgnore: [
    '.git',
    'node_modules',
    'web-ext-artifacts',
    'research',
    '.vscode',
    'dist',
    'build',
  ]
};

// State
let firefox = null;
let reloader = null;
let addonId = null;
let reloadTimer = null;
let isReloading = false;
let tempProfile = null;

/**
 * Read addon ID from manifest.json
 */
async function getAddonId() {
  try {
    const manifestPath = resolve(CONFIG.addonPath, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'));

    // Try different ways to get addon ID
    if (manifest.browser_specific_settings?.gecko?.id) {
      return manifest.browser_specific_settings.gecko.id;
    }
    if (manifest.applications?.gecko?.id) {
      return manifest.applications.gecko.id;
    }

    throw new Error('No addon ID found in manifest.json. Add browser_specific_settings.gecko.id');
  } catch (error) {
    console.error('Error reading manifest:', error.message);
    console.error('Make sure you run asmodeus in a Firefox addon directory with manifest.json');
    process.exit(1);
  }
}

/**
 * Create a Firefox profile with remote debugging enabled
 */
async function createFirefoxProfile() {
  tempProfile = await mkdtemp(join(tmpdir(), 'asmodeus-'));

  const prefsContent = `
user_pref("devtools.debugger.remote-enabled", true);
user_pref("devtools.chrome.enabled", true);
user_pref("devtools.debugger.prompt-connection", false);
user_pref("xpinstall.signatures.required", false);
`;

  await writeFile(join(tempProfile, 'prefs.js'), prefsContent);
  return tempProfile;
}

/**
 * Launch Firefox with remote debugging enabled
 */
async function launchFirefox() {
  console.log('\n🦊 Launching Firefox...');

  // Create or use profile
  const profilePath = CONFIG.profile || await createFirefoxProfile();

  const args = [
    '--profile', profilePath,
    '--start-debugger-server', CONFIG.rdpPort.toString(),
    '--no-remote',
  ];

  // Add --headless if HEADLESS env var is set
  if (process.env.HEADLESS === 'true') {
    args.push('--headless');
  }

  firefox = spawn(CONFIG.firefoxBinary, args, {
    stdio: 'inherit',
    detached: false,
  });

  firefox.on('exit', (code) => {
    console.log(`\n🦊 Firefox exited with code ${code}`);
    cleanup();
    process.exit(code || 0);
  });

  firefox.on('error', (error) => {
    console.error('Failed to launch Firefox:', error.message);
    console.error('Make sure Firefox is installed or set FIREFOX_BINARY environment variable');
    process.exit(1);
  });

  // Wait for Firefox to start and RDP server to be ready
  console.log('⏳ Waiting for Firefox to start...');
  await sleep(3000);
}

/**
 * Connect to Firefox RDP and install addon
 */
async function connectAndInstall() {
  console.log('\n🔌 Connecting to Firefox RDP...');

  reloader = new ExtensionReloader(CONFIG.rdpPort, CONFIG.rdpHost);

  // Retry connection up to 10 times
  for (let i = 0; i < 10; i++) {
    try {
      await reloader.connect();
      console.log('✓ Connected to Firefox');
      break;
    } catch (error) {
      if (i === 9) {
        throw error;
      }
      console.log(`  Retry ${i + 1}/10...`);
      await sleep(1000);
    }
  }

  // Handle RDP errors gracefully
  reloader.client.on('error', (err) => {
    console.warn('⚠️  RDP warning:', err.message);
  });

  reloader.client.on('unsolicited-event', (event) => {
    if (event.type === 'addonListChanged') {
      console.log('📦 Addon list changed');
    }
  });

  // Install addon temporarily
  console.log('\n📦 Installing addon...');
  try {
    const response = await installTemporaryAddon();
    console.log(`✓ Installed addon: ${addonId}`);
  } catch (error) {
    console.error('Failed to install addon:', error.message);
    throw error;
  }
}

/**
 * Install addon temporarily using RDP
 */
async function installTemporaryAddon() {
  const addonPath = resolve(CONFIG.addonPath);

  // Get addons actor
  let addonsActor;
  try {
    const rootResponse = await reloader.client.request('getRoot');
    addonsActor = rootResponse.addonsActor;
  } catch (error) {
    // Fallback for older Firefox
    const tabsResponse = await reloader.client.request('listTabs');
    addonsActor = tabsResponse.addonsActor;
  }

  if (!addonsActor) {
    throw new Error('Firefox does not support temporary addon installation');
  }

  // Install the addon
  return await reloader.client.request({
    to: addonsActor,
    type: 'installTemporaryAddon',
    addonPath: addonPath,
  });
}

/**
 * Reload the addon when files change
 */
async function reloadAddon() {
  if (isReloading) {
    return;
  }

  isReloading = true;
  try {
    await reloader.reloadAddon(addonId);
  } catch (error) {
    console.error('Reload error:', error.message);
  } finally {
    isReloading = false;
  }
}

/**
 * Watch for file changes
 */
function startWatching() {
  console.log('\n👀 Watching for changes in:', CONFIG.addonPath);
  console.log('   Ignoring:', CONFIG.watchIgnore.join(', '));

  const watcher = watch(CONFIG.addonPath, { recursive: true }, (eventType, filename) => {
    if (!filename) return;

    // Ignore certain paths
    const shouldIgnore = CONFIG.watchIgnore.some(pattern =>
      filename.includes(pattern)
    );

    if (shouldIgnore) {
      return;
    }

    console.log(`\n📝 Changed: ${filename}`);

    // Debounce reloads
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadAddon();
    }, CONFIG.debounceMs);
  });

  watcher.on('error', (error) => {
    console.error('Watcher error:', error.message);
  });

  console.log('✓ File watcher started');
  console.log('\n✨ Ready! Edit your files and the addon will auto-reload.\n');
}

/**
 * Cleanup on exit
 */
async function cleanup() {
  if (reloader) {
    reloader.disconnect();
  }

  if (firefox && !firefox.killed) {
    firefox.kill();
  }

  // Clean up temp profile
  if (tempProfile) {
    try {
      await rm(tempProfile, { recursive: true, force: true });
    } catch (err) {
      // Ignore cleanup errors
    }
  }
}

/**
 * Sleep helper
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Main function
 */
async function main() {
  console.log('═══════════════════════════════════════════════════');
  console.log('  Asmodeus - Firefox Addon Development Tool');
  console.log('  Zero npm dependencies. Maximum security.');
  console.log('═══════════════════════════════════════════════════');

  try {
    // Get addon ID from manifest
    addonId = await getAddonId();
    console.log('Addon ID:', addonId);

    // Launch Firefox
    await launchFirefox();

    // Connect and install addon
    await connectAndInstall();

    // Start watching for changes
    startWatching();

  } catch (error) {
    console.error('\n❌ Error:', error.message);
    await cleanup();
    process.exit(1);
  }
}

// Handle cleanup on exit
process.on('SIGINT', async () => {
  console.log('\n\n👋 Shutting down...');
  await cleanup();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await cleanup();
  process.exit(0);
});

// Run
main();
