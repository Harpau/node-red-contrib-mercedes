'use strict';

/**
 * Loaded with `node -r` into every process this skill starts (Node-RED, tools/*.js).
 *
 * 1. Points the addresses in lib/constants.js at the local fake cloud. Nothing else in the
 *    package is replaced: login, tokens, REST, WebSocket and protobuf run unmodified.
 * 2. Refuses every TCP connection that leaves this machine, so a mistake in (1) can never
 *    reach the real Mercedes servers (which answer too many connections with HTTP 429).
 *
 * Both are recorded in VERIFY_NET_LOG, which `control.js doctor` reads.
 */

const fs = require('node:fs');
const Module = require('node:module');
const net = require('node:net');

const cloud = process.env.VERIFY_CLOUD_URL;
const logFile = process.env.VERIFY_NET_LOG;
if (!cloud || !logFile) throw new Error('preload.js needs VERIFY_CLOUD_URL and VERIFY_NET_LOG.');

const log = (entry) => fs.appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...entry })}\n`);

const redirected = new WeakSet();
const load = Module._load;
Module._load = function (request, parent, ...rest) {
  const exported = load.call(this, request, parent, ...rest);
  if (/(^|\/)constants(\.js)?$/.test(request) && exported?.LOGIN_BASE_URL && exported.REGIONS && !redirected.has(exported)) {
    redirected.add(exported);
    exported.LOGIN_BASE_URL = cloud;
    for (const region of Object.values(exported.REGIONS)) {
      region.restUrl = cloud;
      region.widgetUrl = cloud;
      region.websocketUrl = `${cloud.replace(/^http/, 'ws')}/v2/ws`;
    }
    log({ event: 'redirected', from: parent?.filename ?? null });
  }
  return exported;
};

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/i;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  const host = options.host ?? 'localhost';
  if (options.path || LOCAL.test(host)) return connect.apply(this, args);
  log({ event: 'refused', host, port: options.port });
  process.nextTick(() => this.destroy(Object.assign(new Error(`verify: connection to ${host} refused`), { code: 'EVERIFYBLOCKED' })));
  return this;
};
