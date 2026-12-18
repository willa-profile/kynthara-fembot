'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Tiny JSON state store for persistent bot settings (currently the selected
 * model). Writes atomically so a crash cannot leave a half-written file.
 */
class StateStore {
  constructor({ filePath, fsImpl = fs } = {}) {
    if (!filePath) throw new TypeError('StateStore requires filePath.');
    this.filePath = path.resolve(filePath);
    this.fs = fsImpl;
  }

  load() {
    try {
      const raw = this.fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error?.code === 'ENOENT') return {};
      return {};
    }
  }

  save(state) {
    const directory = path.dirname(this.filePath);
    this.fs.mkdirSync(directory, { recursive: true });

    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    this.fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

    try {
      this.fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      // Windows can refuse to replace an existing file in rare cases.
      try {
        this.fs.unlinkSync(this.filePath);
      } catch {
        // Ignore: the rename below reports the real error.
      }
      this.fs.renameSync(tempPath, this.filePath);
    }

    return this.filePath;
  }
}

module.exports = { StateStore };
