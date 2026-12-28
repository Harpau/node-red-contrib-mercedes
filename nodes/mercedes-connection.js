'use strict';

const { createAfterStart, withReason } = require('./common');

// Kürzere Störungen behebt die Verbindung meist selbst, etwa eine Sperre durch eine neue Anmeldung.
const DEFAULT_DELAY_SECONDS = 60;
const MAX_DELAY_SECONDS = 24 * 60 * 60;

/**
 * Fasst den Zustand der Verbindung für Flows zusammen. Die regelmäßigen Pausen gehören zum
 * normalen Betrieb und zählen deshalb als verbunden. Ein laufender Verbindungsversuch sagt
 * noch nichts aus; dann ist das Ergebnis null, und der bisherige Zustand gilt weiter.
 */
function summarize({ state, error }) {
  if (state === 'connected') return 'connected';
  if (state === 'waiting') return error ? 'error' : 'connected';
  if (state === 'blocked' || state === 'auth-required') return state;
  return null;
}

function delaySeconds(value) {
  const seconds = value === undefined || value === null || value === '' ? NaN : Number(value);
  return seconds >= 0 ? Math.min(seconds, MAX_DELAY_SECONDS) : DEFAULT_DELAY_SECONDS;
}

module.exports = function (RED) {
  const afterStart = createAfterStart(RED);

  /**
   * Gibt den Zustand der Verbindung zu Mercedes aus: wenn er sich ändert und auf Anfrage
   * durch eine eingehende Nachricht.
   */
  function ConnectionNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const account = RED.nodes.getNode(config.account);
    const delayMs = delaySeconds(config.delay) * 1000;

    if (!account || typeof account.subscribe !== 'function') {
      node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-connection.status.no-account') });
      return;
    }

    let connection = account.connection;
    let current = 'connecting';
    // Zustand, den der Flow zuletzt bekommen hat
    let reported = null;
    let started = false;
    let timer = null;
    let shownStatus = '';

    function reason() {
      if (current === 'connected') return null;
      return connection.error ?? (current === 'blocked' ? RED._('mercedes-connection.errors.blocked') : null);
    }

    function updateStatus() {
      const text = RED._(`mercedes-connection.status.${current}`);
      let status;
      if (current === 'connected') status = { fill: 'green', shape: 'dot', text };
      else if (current === 'connecting') status = { fill: 'yellow', shape: 'ring', text };
      else if (current === 'blocked') status = { fill: 'red', shape: 'ring', text };
      else status = { fill: current === 'error' ? 'yellow' : 'red', shape: 'ring', text: withReason(text, connection.error) };
      const key = JSON.stringify(status);
      if (key !== shownStatus) {
        shownStatus = key;
        node.status(status);
      }
    }

    function fill(msg) {
      const ok = current === 'connected';
      msg.payload = {
        state: current,
        ok,
        error: reason(),
        nextAttemptAt: (!ok && connection.nextAttemptAt?.toISOString()) || null,
      };
      if (msg.topic === undefined) msg.topic = account.name || account.id;
      return msg;
    }

    function cancelReport() {
      clearTimeout(timer);
      timer = null;
    }

    function report() {
      cancelReport();
      const previous = reported;
      reported = current;
      node.send(fill({ previous }));
    }

    /** Meldet einen neuen Zustand, eine Störung erst, wenn sie so lange dauert wie eingestellt. */
    function reportChange() {
      if (!started || current === 'connecting') return;
      if (current === reported) {
        cancelReport();
        return;
      }
      const alreadyFaulty = reported !== null && reported !== 'connected';
      // Eine fehlende Anmeldung behebt sich nicht von selbst.
      const immediately = current === 'connected' || current === 'auth-required' || alreadyFaulty || delayMs === 0;
      if (immediately) report();
      else timer ??= setTimeout(report, delayMs);
    }

    const unsubscribe = account.subscribe({
      connection(info) {
        connection = info;
        current = summarize(info) ?? current;
        updateStatus();
        reportChange();
      },
    });
    const cancelStart = afterStart(() => {
      started = true;
      reportChange();
    });

    node.on('input', (msg, send, done) => {
      send(fill(msg));
      done();
    });

    node.on('close', () => {
      cancelStart();
      cancelReport();
      unsubscribe();
      node.status({});
    });
  }

  RED.nodes.registerType('mercedes-connection', ConnectionNode);
};
