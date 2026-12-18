'use strict';

/**
 * Optional numeric metadata, converted honestly.
 *
 * `Number(value)` is a booby trap for API data:
 *
 *   Number(null)      === 0      // "no score" becomes a score of zero
 *   Number(undefined) === NaN
 *   Number('')        === 0      // an empty field becomes zero
 *   Number('   ')     === 0
 *   Number('n/a')     === NaN
 *   Number(true)      === 1
 *
 * A zero that came from `null` is a fabricated fact: "this title has 0 episodes"
 * and "the provider did not say" are different statements. These helpers keep
 * that distinction: absent or unusable values become `null`, and a legitimate
 * numeric zero stays zero.
 *
 * The functions are deliberately strict about types — a boolean or an object is
 * not a number, and is reported as unavailable rather than coerced.
 */

/**
 * @param {unknown} value raw metadata from an API
 * @returns {number|null} a finite number, or null when the value is absent
 */
function optionalNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;

  const text = value.trim();
  if (!text) return null;

  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * A count: an integer or nothing.
 *
 * A fractional value for "how many episodes" is malformed data, not a number to
 * round; rounding would invent a value the provider never stated.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function optionalInteger(value) {
  const number = optionalNumber(value);
  if (number === null) return null;
  return Number.isInteger(number) ? number : null;
}

module.exports = {
  optionalInteger,
  optionalNumber,
};
