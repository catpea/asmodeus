#!/usr/bin/env node

import { FirefoxRDPClient } from './rdp-client.js';

async function test() {
  console.log('Testing RDP client...');
  console.log('Make sure Firefox is running with:');
  console.log('  firefox --start-debugger-server 6005 --no-remote --headless');
  console.log('');

  const client = new FirefoxRDPClient();

  client.on('error', (err) => {
    console.error('Client error:', err.message);
  });

  client.on('end', () => {
    console.log('Connection ended');
  });

  try {
    console.log('Connecting to localhost:6005...');
    await client.connect(6005, 'localhost');
    console.log('✓ Connected!');

    console.log('\nSending getRoot request...');
    const rootResponse = await client.request('getRoot');
    console.log('✓ Root response:', JSON.stringify(rootResponse, null, 2));

    console.log('\nSending listAddons request...');
    const addonsResponse = await client.request('listAddons');
    console.log('✓ Addons:', (addonsResponse.addons || []).map(a => a.id));

    client.disconnect();
    console.log('\n✓ Test passed!');
    process.exit(0);

  } catch (error) {
    console.error('\n✗ Test failed:', error.message);
    client.disconnect();
    process.exit(1);
  }
}

test();
