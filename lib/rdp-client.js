import net from 'net';
import EventEmitter from 'events';

const DEFAULT_PORT = 6005;
const DEFAULT_HOST = '127.0.0.1';

const UNSOLICITED_EVENTS = new Set([
  'tabNavigated', 'styleApplied', 'propertyChange',
  'networkEventUpdate', 'networkEvent', 'newMutations',
  'frameUpdate', 'tabListChanged', 'addonListChanged'
]);

/**
 * Parse RDP message format: BYTE_LENGTH:JSON_DATA
 */
function parseRDPMessage(data) {
  const str = data.toString();
  const colonIndex = str.indexOf(':');

  if (colonIndex < 1) {
    return { data };
  }

  const byteLength = parseInt(str.slice(0, colonIndex));
  if (isNaN(byteLength)) {
    return {
      data,
      error: new Error('Invalid RDP message length'),
      fatal: true
    };
  }

  const remainingLength = data.length - (colonIndex + 1);
  if (remainingLength < byteLength) {
    return { data }; // Need more data
  }

  const messageStart = colonIndex + 1;
  const messageData = data.slice(messageStart, messageStart + byteLength);
  const remaining = data.slice(messageStart + byteLength);

  try {
    return {
      data: remaining,
      rdpMessage: JSON.parse(messageData.toString())
    };
  } catch (error) {
    return { data: remaining, error, fatal: false };
  }
}

/**
 * Firefox Remote Debugging Protocol Client
 */
export class FirefoxRDPClient extends EventEmitter {
  constructor() {
    super();
    this._incoming = Buffer.alloc(0);
    this._pending = [];
    this._active = new Map();
    this._connection = null;
  }

  connect(port = DEFAULT_PORT, host = DEFAULT_HOST) {
    return new Promise((resolve, reject) => {
      const conn = net.createConnection({ port, host });

      conn.on('connect', () => {
        this._connection = conn;
        this._expectReply('root', { resolve, reject });
      });

      conn.on('data', (data) => this._onData(data));
      conn.on('error', (err) => {
        if (!this._connection) {
          reject(err);
        } else {
          this.emit('error', err);
        }
      });
      conn.on('end', () => this.emit('end'));
      conn.on('timeout', () => this.emit('timeout'));
    });
  }

  disconnect() {
    if (!this._connection) return;

    this._connection.end();
    this._connection = null;
    this._rejectAllRequests(new Error('RDP connection closed'));
  }

  request(requestProps) {
    const request = typeof requestProps === 'string'
      ? { to: 'root', type: requestProps }
      : requestProps;

    if (!request.to) {
      throw new Error(`RDP request missing target actor: ${request.type}`);
    }

    return new Promise((resolve, reject) => {
      this._pending.push({ request, deferred: { resolve, reject } });
      this._flushPendingRequests();
    });
  }

  _flushPendingRequests() {
    this._pending = this._pending.filter(({ request, deferred }) => {
      // Wait if there's already an active request for this actor
      if (this._active.has(request.to)) {
        return true;
      }

      if (!this._connection) {
        deferred.reject(new Error('RDP connection closed'));
        return false;
      }

      try {
        const json = JSON.stringify(request);
        const message = `${Buffer.from(json).length}:${json}`;
        this._connection.write(message);
        this._expectReply(request.to, deferred);
      } catch (err) {
        deferred.reject(err);
      }

      return false; // Remove from pending
    });
  }

  _expectReply(actor, deferred) {
    if (this._active.has(actor)) {
      throw new Error(`${actor} already has an active request`);
    }
    this._active.set(actor, deferred);
  }

  _handleMessage(rdpData) {
    // Handle messages without sender
    if (!rdpData.from) {
      if (rdpData.error) {
        this.emit('rdp-error', rdpData);
      } else {
        this.emit('error', new Error(
          `RDP message missing sender: ${JSON.stringify(rdpData)}`
        ));
      }
      return;
    }

    // Handle unsolicited events
    if (UNSOLICITED_EVENTS.has(rdpData.type)) {
      this.emit('unsolicited-event', rdpData);
      return;
    }

    // Handle expected replies
    if (this._active.has(rdpData.from)) {
      const deferred = this._active.get(rdpData.from);
      this._active.delete(rdpData.from);

      if (rdpData.error) {
        deferred.reject(rdpData);
      } else {
        deferred.resolve(rdpData);
      }

      this._flushPendingRequests();
      return;
    }

    // Unexpected message
    this.emit('error', new Error(
      `Unexpected RDP message: ${JSON.stringify(rdpData)}`
    ));
  }

  _readMessage() {
    const { data, rdpMessage, error, fatal } = parseRDPMessage(this._incoming);
    this._incoming = data;

    if (error) {
      this.emit('error', new Error(`RDP parse error: ${error.message}`));
      if (fatal) {
        this.disconnect();
      }
      return !fatal;
    }

    if (!rdpMessage) {
      return false; // Need more data
    }

    this._handleMessage(rdpMessage);
    return true; // Continue parsing
  }

  _onData(data) {
    this._incoming = Buffer.concat([this._incoming, data]);
    while (this._readMessage()) {
      // Keep parsing messages
    }
  }

  _rejectAllRequests(error) {
    for (const deferred of this._active.values()) {
      deferred.reject(error);
    }
    this._active.clear();

    for (const { deferred } of this._pending) {
      deferred.reject(error);
    }
    this._pending = [];
  }
}

/**
 * High-level Extension Reloader
 */
export class ExtensionReloader {
  constructor(port = DEFAULT_PORT, host = DEFAULT_HOST) {
    this.port = port;
    this.host = host;
    this.client = null;
    this.supportsReload = false;
  }

  async connect() {
    this.client = new FirefoxRDPClient();
    await this.client.connect(this.port, this.host);
    console.log(`✓ Connected to Firefox on ${this.host}:${this.port}`);
  }

  disconnect() {
    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
  }

  async getInstalledAddon(addonId) {
    const response = await this.client.request('listAddons');
    const addon = (response.addons || []).find(a => a.id === addonId);

    if (!addon) {
      throw new Error(`Addon not found: ${addonId}`);
    }

    return addon;
  }

  async checkForAddonReloading(addon) {
    if (this.supportsReload) {
      return addon;
    }

    const response = await this.client.request({
      to: addon.actor,
      type: 'requestTypes',
    });

    if (!response.requestTypes || !response.requestTypes.includes('reload')) {
      throw new Error('Firefox version does not support addon reloading');
    }

    this.supportsReload = true;
    return addon;
  }

  async reloadAddon(addonId) {
    const addon = await this.getInstalledAddon(addonId);
    await this.checkForAddonReloading(addon);

    await this.client.request({
      to: addon.actor,
      type: 'reload',
    });

    console.log(`✓ Reloaded ${addonId} at ${new Date().toTimeString()}`);
  }
}
