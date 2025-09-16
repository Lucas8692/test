/*
  UniApp WeChat Mini Program BLE Utility

  Features:
  - Initialize/cleanup Bluetooth adapter
  - Scan for devices with callbacks
  - Connect/disconnect with timeout and state tracking
  - Discover services and characteristics
  - Enable notifications and handle notify events
  - Read/Write with chunking and UTF-8 helpers
  - Lightweight event system (on/off/emit)

  Target: MP-WEIXIN via uni.* APIs
*/

/* eslint-disable no-underscore-dangle */

const DEFAULT_CONNECT_TIMEOUT_MS = 12000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 12000;
const DEFAULT_MTU_SIZE = 20; // conservative default for compatibility

function ensureUniAvailable() {
  if (typeof uni === 'undefined') {
    throw new Error('uni.* APIs are not available in this environment');
  }
}

function arrayBufferFromStringUtf8(text) {
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  if (!encoder) {
    const utf8 = [];
    for (let i = 0; i < text.length; i += 1) {
      let charCode = text.charCodeAt(i);
      if (charCode < 0x80) {
        utf8.push(charCode);
      } else if (charCode < 0x800) {
        utf8.push(0xc0 | (charCode >> 6));
        utf8.push(0x80 | (charCode & 0x3f));
      } else if (charCode < 0xd800 || charCode >= 0xe000) {
        utf8.push(0xe0 | (charCode >> 12));
        utf8.push(0x80 | ((charCode >> 6) & 0x3f));
        utf8.push(0x80 | (charCode & 0x3f));
      } else {
        i += 1;
        const next = text.charCodeAt(i);
        charCode = 0x10000 + (((charCode & 0x3ff) << 10) | (next & 0x3ff));
        utf8.push(0xf0 | (charCode >> 18));
        utf8.push(0x80 | ((charCode >> 12) & 0x3f));
        utf8.push(0x80 | ((charCode >> 6) & 0x3f));
        utf8.push(0x80 | (charCode & 0x3f));
      }
    }
    const buf = new ArrayBuffer(utf8.length);
    const view = new Uint8Array(buf);
    view.set(utf8);
    return buf;
  }
  return encoder.encode(text).buffer;
}

function hexStringFromArrayBuffer(buffer) {
  const view = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    const h = view[i].toString(16).padStart(2, '0');
    hex += h;
  }
  return hex;
}

function concatArrayBuffers(buffers) {
  const total = buffers.reduce((sum, b) => sum + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  buffers.forEach((buf) => {
    out.set(new Uint8Array(buf), offset);
    offset += buf.byteLength;
  });
  return out.buffer;
}

function splitArrayBuffer(buffer, chunkSize) {
  const chunks = [];
  const view = new Uint8Array(buffer);
  for (let i = 0; i < view.length; i += chunkSize) {
    chunks.push(view.slice(i, i + chunkSize).buffer);
  }
  return chunks;
}

function promisifyUni(apiName, options) {
  ensureUniAvailable();
  return new Promise((resolve, reject) => {
    try {
      uni[apiName]({
        ...options,
        success: (res) => resolve(res),
        fail: (err) => reject(err),
      });
    } catch (err) {
      reject(err);
    }
  });
}

class EventBus {
  constructor() {
    this._listeners = new Map();
  }

  on(eventName, handler) {
    if (!this._listeners.has(eventName)) {
      this._listeners.set(eventName, new Set());
    }
    this._listeners.get(eventName).add(handler);
  }

  off(eventName, handler) {
    if (!this._listeners.has(eventName)) return;
    if (!handler) {
      this._listeners.delete(eventName);
      return;
    }
    this._listeners.get(eventName).delete(handler);
  }

  emit(eventName, payload) {
    if (!this._listeners.has(eventName)) return;
    this._listeners.get(eventName).forEach((fn) => {
      try { fn(payload); } catch (e) { /* swallow */ }
    });
  }
}

export default class UniBle {
  constructor(options = {}) {
    this.debug = !!options.debug;
    this.connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
    this.discoverTimeoutMs = options.discoverTimeoutMs || DEFAULT_DISCOVER_TIMEOUT_MS;
    this.mtuSize = options.mtuSize || DEFAULT_MTU_SIZE;

    this.preferredServiceId = options.serviceId || null;
    this.preferredNotifyCharacteristicId = options.notifyCharacteristicId || null;
    this.preferredWriteCharacteristicId = options.writeCharacteristicId || null;
    this.preferredReadCharacteristicId = options.readCharacteristicId || null;

    this.adapterOpened = false;
    this.isScanning = false;
    this.connectedDeviceId = null;
    this.connected = false;

    this.currentServiceId = null;
    this.notifyCharacteristicId = null;
    this.writeCharacteristicId = null;
    this.readCharacteristicId = null;

    this._bus = new EventBus();
    this._onBLEConnectionStateChange = this._handleConnectionStateChange.bind(this);
    this._onBLECharacteristicValueChange = this._handleNotifyValueChange.bind(this);
  }

  log(...args) {
    if (this.debug) {
      console.log('[UniBle]', ...args);
    }
  }

  on(eventName, handler) { this._bus.on(eventName, handler); }
  off(eventName, handler) { this._bus.off(eventName, handler); }

  async initAdapter() {
    ensureUniAvailable();
    if (this.adapterOpened) return;
    await promisifyUni('openBluetoothAdapter', {});
    this.adapterOpened = true;
    uni.onBLEConnectionStateChange(this._onBLEConnectionStateChange);
    uni.onBLECharacteristicValueChange(this._onBLECharacteristicValueChange);
    this.log('Bluetooth adapter opened');
  }

  async ensureAdapterAvailable() {
    await this.initAdapter();
    const { available } = await promisifyUni('getBluetoothAdapterState', {});
    if (!available) {
      throw new Error('Bluetooth adapter is not available (turned off)');
    }
    return true;
  }

  async startScan(options = {}, onDeviceFound) {
    await this.ensureAdapterAvailable();
    if (this.isScanning) return;
    this.isScanning = true;
    const { services = [], allowDuplicatesKey = false, interval = 0 } = options;
    await promisifyUni('startBluetoothDevicesDiscovery', {
      services,
      allowDuplicatesKey,
      interval,
    });
    this.log('Scanning started');

    if (onDeviceFound) {
      this.on('deviceFound', onDeviceFound);
    }

    try { if (typeof uni.offBluetoothDeviceFound === 'function') uni.offBluetoothDeviceFound(); } catch (e) { /* noop */ }
    uni.onBluetoothDeviceFound((res) => {
      const devices = res && res.devices ? res.devices : [];
      devices.forEach((d) => {
        this._bus.emit('deviceFound', d);
      });
    });
  }

  async stopScan() {
    if (!this.isScanning) return;
    await promisifyUni('stopBluetoothDevicesDiscovery', {});
    this.isScanning = false;
    this.log('Scanning stopped');
  }

  _handleConnectionStateChange(res) {
    const { deviceId, connected } = res;
    this.connected = connected;
    if (connected) {
      this.connectedDeviceId = deviceId;
      this._bus.emit('connected', { deviceId });
    } else {
      this._bus.emit('disconnected', { deviceId });
      if (this.connectedDeviceId === deviceId) {
        this.connectedDeviceId = null;
      }
    }
  }

  _handleNotifyValueChange(res) {
    const { deviceId, serviceId, characteristicId, value } = res;
    this._bus.emit('notify', { deviceId, serviceId, characteristicId, value });
  }

  async connect(deviceId) {
    await this.ensureAdapterAvailable();
    if (!deviceId) throw new Error('deviceId is required to connect');
    if (this.connected && this.connectedDeviceId === deviceId) return;

    const connectPromise = promisifyUni('createBLEConnection', { deviceId });
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('BLE connect timeout')), this.connectTimeoutMs);
    });
    await Promise.race([connectPromise, timeoutPromise]);
    this.connectedDeviceId = deviceId;
    this.connected = true;
    this.log('Connected to', deviceId);
  }

  async disconnect() {
    if (!this.connectedDeviceId) return;
    try {
      await promisifyUni('closeBLEConnection', { deviceId: this.connectedDeviceId });
    } finally {
      this.connected = false;
      const closedId = this.connectedDeviceId;
      this.connectedDeviceId = null;
      this._bus.emit('disconnected', { deviceId: closedId });
    }
  }

  async discoverGATT(options = {}) {
    if (!this.connectedDeviceId) throw new Error('No connected device');
    const deviceId = this.connectedDeviceId;

    const discoverPromise = (async () => {
      const { services } = await promisifyUni('getBLEDeviceServices', { deviceId });
      let targetServiceId = this.preferredServiceId;
      if (!targetServiceId) {
        const primary = services.find((s) => s.isPrimary);
        targetServiceId = primary ? primary.uuid : (services[0] && services[0].uuid);
      }
      if (!targetServiceId) throw new Error('No services found on device');

      const { characteristics } = await promisifyUni('getBLEDeviceCharacteristics', {
        deviceId,
        serviceId: targetServiceId,
      });

      const findChar = (predicate) => characteristics.find(predicate);

      const chosenNotify = this.preferredNotifyCharacteristicId
        || (findChar((c) => c.properties && (c.properties.notify || c.properties.indicate)));
      const chosenWrite = this.preferredWriteCharacteristicId
        || (findChar((c) => c.properties && (c.properties.writeNoResponse || c.properties.write)));
      const chosenRead = this.preferredReadCharacteristicId
        || findChar((c) => c.properties && c.properties.read);

      this.currentServiceId = targetServiceId;
      this.notifyCharacteristicId = typeof chosenNotify === 'string' ? chosenNotify : (chosenNotify && chosenNotify.uuid);
      this.writeCharacteristicId = typeof chosenWrite === 'string' ? chosenWrite : (chosenWrite && chosenWrite.uuid);
      this.readCharacteristicId = typeof chosenRead === 'string' ? chosenRead : (chosenRead && chosenRead.uuid);

      return {
        serviceId: this.currentServiceId,
        notifyCharacteristicId: this.notifyCharacteristicId,
        writeCharacteristicId: this.writeCharacteristicId,
        readCharacteristicId: this.readCharacteristicId,
        services,
        characteristics,
      };
    })();

    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('GATT discovery timeout')), this.discoverTimeoutMs);
    });

    return Promise.race([discoverPromise, timeoutPromise]);
  }

  async enableNotify() {
    if (!this.connectedDeviceId) throw new Error('No connected device');
    if (!this.currentServiceId || !this.notifyCharacteristicId) {
      throw new Error('Notify characteristic is not set');
    }
    await promisifyUni('notifyBLECharacteristicValueChange', {
      deviceId: this.connectedDeviceId,
      serviceId: this.currentServiceId,
      characteristicId: this.notifyCharacteristicId,
      state: true,
    });
  }

  async read() {
    if (!this.connectedDeviceId) throw new Error('No connected device');
    if (!this.currentServiceId || !this.readCharacteristicId) {
      throw new Error('Read characteristic is not set');
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('BLE read timeout'));
        }
      }, 8000);

      const handler = ({ deviceId, serviceId, characteristicId, value }) => {
        if (
          deviceId === this.connectedDeviceId &&
          serviceId === this.currentServiceId &&
          characteristicId === this.readCharacteristicId
        ) {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            this.off('notify', handler);
            resolve(value);
          }
        }
      };

      this.on('notify', handler);

      promisifyUni('readBLECharacteristicValue', {
        deviceId: this.connectedDeviceId,
        serviceId: this.currentServiceId,
        characteristicId: this.readCharacteristicId,
      }).catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          this.off('notify', handler);
          reject(err);
        }
      });
    });
  }

  async write(payload) {
    if (!this.connectedDeviceId) throw new Error('No connected device');
    if (!this.currentServiceId || !this.writeCharacteristicId) {
      throw new Error('Write characteristic is not set');
    }
    let buffer;
    if (payload instanceof ArrayBuffer) {
      buffer = payload;
    } else if (ArrayBuffer.isView(payload)) {
      buffer = payload.buffer;
    } else if (typeof payload === 'string') {
      buffer = arrayBufferFromStringUtf8(payload);
    } else {
      throw new Error('Unsupported payload type; expected ArrayBuffer, TypedArray, or string');
    }

    const chunks = splitArrayBuffer(buffer, this.mtuSize);
    for (let i = 0; i < chunks.length; i += 1) {
      await promisifyUni('writeBLECharacteristicValue', {
        deviceId: this.connectedDeviceId,
        serviceId: this.currentServiceId,
        characteristicId: this.writeCharacteristicId,
        value: chunks[i],
      });
      // Small delay can improve stability on some devices
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  }

  getCurrentDescriptor() {
    return {
      deviceId: this.connectedDeviceId,
      serviceId: this.currentServiceId,
      notifyCharacteristicId: this.notifyCharacteristicId,
      writeCharacteristicId: this.writeCharacteristicId,
      readCharacteristicId: this.readCharacteristicId,
    };
  }

  onNotify(handler) {
    this.on('notify', handler);
  }

  async destroy() {
    try {
      await this.stopScan();
    } catch (e) {}
    try {
      await this.disconnect();
    } catch (e) {}
    try {
      if (this.adapterOpened) {
        uni.offBLEConnectionStateChange(this._onBLEConnectionStateChange);
        uni.offBLECharacteristicValueChange(this._onBLECharacteristicValueChange);
        await promisifyUni('closeBluetoothAdapter', {});
      }
    } finally {
      this.adapterOpened = false;
    }
  }

  static utils = {
    arrayBufferFromStringUtf8,
    hexStringFromArrayBuffer,
    concatArrayBuffers,
  };
}