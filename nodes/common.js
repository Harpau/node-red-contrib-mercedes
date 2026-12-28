'use strict';

// Ein längerer Text ragt im Editor weit über den Node hinaus.
const MAX_REASON_LENGTH = 80;

/** Hängt an einen Statustext den Grund an, etwa "Verbindungsfehler: Zeitüberschreitung". */
function withReason(text, reason) {
  const line = String(reason ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return text;
  return `${text}: ${line.length > MAX_REASON_LENGTH ? `${line.slice(0, MAX_REASON_LENGTH - 1).trimEnd()}…` : line}`;
}

/**
 * Liefert eine Funktion, die einen Rückruf ausführt, sobald alle Nodes gestartet sind; was ein
 * Node vorher sendet, kann verloren gehen. Alle Rückrufe teilen sich einen Listener. Die
 * Funktion gibt ihrerseits eine zum Abmelden zurück.
 */
function createAfterStart(RED) {
  const waiting = new Set();
  let listening = false;
  return (callback) => {
    if (!listening) {
      listening = true;
      RED.events.once('flows:started', () => {
        listening = false;
        const callbacks = [...waiting];
        waiting.clear();
        for (const run of callbacks) run();
      });
    }
    waiting.add(callback);
    return () => waiting.delete(callback);
  };
}

module.exports = { createAfterStart, withReason };
