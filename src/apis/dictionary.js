'use strict';

const { WebError, WEB_CODES } = require('../web/errors');

const WORD_PATTERN = /^[a-z][a-z'’-]{0,40}$/i;

class DictionaryProvider {
  constructor({ http } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('DictionaryProvider requires an HTTP JSON client.');
    }
    this.http = http;
  }

  async define(word, { signal = null } = {}) {
    const normalized = String(word ?? '').trim().toLowerCase();
    if (!WORD_PATTERN.test(normalized)) {
      throw new WebError(WEB_CODES.INVALID_INPUT, 'The dictionary accepts a single English word.');
    }

    const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(normalized)}`;

    let data;
    try {
      data = await this.http.getJson(url, { ttlMs: 24 * 60 * 60 * 1000, signal });
    } catch (error) {
      if (error?.code === WEB_CODES.NOT_FOUND) return null;
      throw error;
    }

    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry || typeof entry !== 'object') return null;

    const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
    const phonetic = String(
      entry.phonetic
      || phonetics.find((item) => item?.text)?.text
      || '',
    ).trim();

    const meanings = (Array.isArray(entry.meanings) ? entry.meanings : [])
      .slice(0, 3)
      .map((meaning) => ({
        partOfSpeech: String(meaning?.partOfSpeech || '').trim(),
        definitions: (Array.isArray(meaning?.definitions) ? meaning.definitions : [])
          .slice(0, 3)
          .map((definition) => ({
            definition: String(definition?.definition || '').trim(),
            example: String(definition?.example || '').trim(),
          }))
          .filter((definition) => definition.definition),
      }))
      .filter((meaning) => meaning.definitions.length > 0);

    if (meanings.length === 0) return null;

    return {
      word: String(entry.word || normalized).trim(),
      phonetic,
      origin: String(entry.origin || '').trim(),
      meanings,
      source: 'dictionaryapi.dev',
    };
  }
}

module.exports = {
  DictionaryProvider,
  WORD_PATTERN,
};
