'use strict';

const { COMMAND_NAMES } = require('../lib');

const FROM_MESSAGE = 'msg';

const isEmpty = (value) => value === undefined || value === null || value === '';

module.exports = function (RED) {
  /**
   * Sendet einen Befehl an ein Fahrzeug, sobald eine Nachricht eintrifft, und
   * gibt das Ergebnis aus. Scheitert der Befehl, endet die Nachricht mit einem
   * Fehler, den ein Catch-Node abfangen kann.
   */
  function CommandNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const account = RED.nodes.getNode(config.account);
    const configuredVin = (config.vin || '').trim().toUpperCase();
    const configuredCommand = config.command === FROM_MESSAGE || COMMAND_NAMES.includes(config.command) ? config.command : 'maxSoc';
    const configuredMaxSoc = isEmpty(config.maxSoc) ? undefined : Number(config.maxSoc);
    const configuredProgram = isEmpty(config.program) ? undefined : String(config.program);

    if (!account || typeof account.subscribe !== 'function') {
      node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.no-account') });
      return;
    }

    let running = 0;
    // Befehle brauchen die Live-Verbindung; das Abonnement startet sie.
    const unsubscribe = account.subscribe({
      connection(info) {
        if (running > 0) return;
        if (info.state === 'auth-required') {
          node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.auth-required') });
        } else if (info.state === 'blocked') {
          node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.blocked') });
        }
      },
    });

    /** Ohne eingetragene VIN gilt das Fahrzeug des Kontos, sofern es nur eines gibt. */
    async function resolveVin() {
      if (configuredVin) return configuredVin;
      const vehicles = await account.getVehicles();
      if (vehicles.length === 1) return vehicles[0].vin;
      throw new Error(RED._(vehicles.length === 0 ? 'mercedes-command.errors.no-vehicle' : 'mercedes-command.errors.vin-required'));
    }

    /** Stellt die Parameter aus der Konfiguration des Nodes und der Nachricht zusammen. */
    function buildParams(name, msg) {
      const payload = msg.payload;
      const fromObject = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const scalar = typeof payload === 'number' || typeof payload === 'string' ? payload : undefined;

      if (name === 'maxSoc') {
        return {
          value: configuredMaxSoc ?? fromObject.value ?? scalar,
          program: configuredProgram ?? fromObject.program,
        };
      }
      if (name === 'chargeProgram') {
        return {
          program: configuredProgram ?? fromObject.program ?? scalar,
          maxSoc: configuredMaxSoc ?? fromObject.maxSoc,
        };
      }
      return {};
    }

    node.on('input', async (msg, send, done) => {
      const name = configuredCommand === FROM_MESSAGE ? msg.command : configuredCommand;
      running += 1;
      node.status({ fill: 'blue', shape: 'dot', text: RED._('mercedes-command.status.sending') });
      try {
        if (!COMMAND_NAMES.includes(name)) {
          throw new Error(RED._('mercedes-command.errors.unknown-command', { command: String(name), commands: COMMAND_NAMES.join(', ') }));
        }
        const vin = await resolveVin();
        const result = await account.client.executeCommand(vin, name, buildParams(name, msg));
        msg.payload = result;
        if (msg.topic === undefined) msg.topic = vin;
        node.status({
          fill: 'green',
          shape: 'dot',
          text: RED._('mercedes-command.status.done', { time: new Date().toLocaleTimeString() }),
        });
        send(msg);
        done();
      } catch (error) {
        node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.failed') });
        done(error);
      } finally {
        running -= 1;
      }
    });

    node.on('close', () => {
      unsubscribe();
      node.status({});
    });
  }

  RED.nodes.registerType('mercedes-command', CommandNode);
};
