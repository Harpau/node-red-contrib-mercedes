'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Legt Token und Geräte-ID in einer JSON-Datei ab, die nur der Besitzer lesen darf.
 * Für die Kommandozeilen-Skripte gedacht; in Node-RED übernimmt später der
 * Credential-Speicher diese Aufgabe.
 */
class FileTokenStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
  }

  async load() {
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
      throw new Error(`Die Token-Datei ${this.filePath} ist beschädigt. Bitte löschen und neu anmelden.`);
    }
  }

  async save(data) {
    // Erst in eine temporäre Datei schreiben, damit ein Abbruch die alte Datei nicht zerstört.
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  async clear() {
    await fs.rm(this.filePath, { force: true });
  }
}

module.exports = { FileTokenStore };
