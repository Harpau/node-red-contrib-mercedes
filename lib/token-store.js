'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// Zugriffe je Datei, auch über mehrere FileTokenStore hinweg: Nach einem Deploy kann die alte
// Sitzung eines Kontos noch schreiben, während die neue schon liest.
const queues = new Map();

/**
 * Legt Token und Geräte-ID in einer JSON-Datei ab, die nur der Besitzer lesen darf.
 * Für die Kommandozeilen-Skripte gedacht; in Node-RED übernimmt später der
 * Credential-Speicher diese Aufgabe.
 */
class FileTokenStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
  }

  load() {
    return this._enqueue(() => this._read());
  }

  async _read() {
    let text;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch {
      const error = new Error(`Die Token-Datei ${this.filePath} ist beschädigt. Bitte löschen und neu anmelden.`);
      error.code = 'CORRUPT';
      throw error;
    }
  }

  save(data) {
    return this._enqueue(async () => {
      // Erst in eine temporäre Datei schreiben, damit ein Abbruch die alte Datei nicht zerstört.
      // `flush` bringt den Inhalt vor dem Umbenennen auf den Datenträger; sonst bliebe nach
      // einem Stromausfall womöglich eine leere Datei zurück.
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}-${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush: true });
        await fs.rename(temporary, this.filePath);
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    });
  }

  clear() {
    return this._enqueue(() => fs.rm(this.filePath, { force: true }));
  }

  /** Nacheinander ausführen, damit sich Lesen, Speichern und Löschen nicht überholen. */
  _enqueue(task) {
    const result = (queues.get(this.filePath) ?? Promise.resolve()).then(task);
    queues.set(this.filePath, result.catch(() => {}));
    return result;
  }
}

module.exports = { FileTokenStore };
