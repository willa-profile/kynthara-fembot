'use strict';

const MAX_EXPRESSION_LENGTH = 256;
const MAX_TOKENS = 128;
const MAX_NESTING = 16;
const MAX_ABS_RESULT = 1e100;
const CONSTANTS = Object.freeze({ pi: Math.PI, e: Math.E });
const FUNCTIONS = Object.freeze({
  abs: Math.abs, sqrt: Math.sqrt, sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan, ln: Math.log, log: Math.log10,
  exp: Math.exp, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  min: Math.min, max: Math.max, pow: Math.pow,
});

class ExpressionParser {
  constructor(source) {
    this.source = String(source ?? '').trim();
    if (!this.source || this.source.length > MAX_EXPRESSION_LENGTH) throw new TypeError(`Expression must contain 1-${MAX_EXPRESSION_LENGTH} characters`);
    this.tokens = this.tokenize();
    if (this.tokens.length > MAX_TOKENS) throw new TypeError('Expression is too complex');
    this.position = 0;
    this.depth = 0;
    this.operations = 0;
  }

  tokenize() {
    const tokens = [];
    const pattern = /\s*(?:(\d+(?:\.\d*)?|\.\d+)(?:([eE][+-]?\d+))?|([A-Za-z]+)|([()+\-*/%^,]))/gy;
    let offset = 0;
    while (offset < this.source.length) {
      pattern.lastIndex = offset;
      const match = pattern.exec(this.source);
      if (!match || match.index !== offset) throw new TypeError(`Invalid expression near character ${offset + 1}`);
      const raw = match[0].trim();
      if (!raw) { offset = pattern.lastIndex; continue; }
      if (match[1]) tokens.push({ type: 'number', value: Number(`${match[1]}${match[2] ?? ''}`) });
      else if (match[3]) tokens.push({ type: 'name', value: match[3].toLowerCase() });
      else tokens.push({ type: 'symbol', value: match[4] });
      offset = pattern.lastIndex;
    }
    tokens.push({ type: 'end', value: '' });
    return tokens;
  }

  peek(value = null) {
    const token = this.tokens[this.position];
    return value === null ? token : token.value === value;
  }

  take(value) {
    if (!this.peek(value)) throw new TypeError(`Expected "${value}"`);
    this.position += 1;
  }

  operation(value) {
    this.operations += 1;
    if (this.operations > MAX_TOKENS) throw new TypeError('Expression is too complex');
    if (!Number.isFinite(value) || Math.abs(value) > MAX_ABS_RESULT) throw new RangeError('Result is outside the supported numeric range');
    return value;
  }

  parse() {
    const value = this.expression(0);
    if (this.peek().type !== 'end') throw new TypeError(`Unexpected token "${this.peek().value}"`);
    return this.operation(value);
  }

  expression(minBindingPower) {
    let left = this.prefix();
    while (true) {
      const operator = this.peek().value;
      const binding = operator === '+' || operator === '-' ? [1, 2]
        : ['*', '/', '%'].includes(operator) ? [3, 4]
          : operator === '^' ? [6, 5] : null;
      if (!binding || binding[0] < minBindingPower) break;
      this.position += 1;
      const right = this.expression(binding[1]);
      if ((operator === '/' || operator === '%') && right === 0) throw new RangeError('Division by zero');
      if (operator === '^' && Math.abs(right) > 1000) throw new RangeError('Exponent is too large');
      const result = operator === '+' ? left + right
        : operator === '-' ? left - right
          : operator === '*' ? left * right
            : operator === '/' ? left / right
              : operator === '%' ? left % right
                : left ** right;
      left = this.operation(result);
    }
    return left;
  }

  prefix() {
    const token = this.peek();
    if (token.value === '+' || token.value === '-') {
      this.position += 1;
      const value = this.expression(5);
      return this.operation(token.value === '-' ? -value : value);
    }
    if (token.value === '(') {
      this.position += 1;
      this.depth += 1;
      if (this.depth > MAX_NESTING) throw new TypeError('Expression nesting limit exceeded');
      const value = this.expression(0);
      this.take(')');
      this.depth -= 1;
      return value;
    }
    if (token.type === 'number') {
      this.position += 1;
      if (!Number.isFinite(token.value)) throw new TypeError('Invalid numeric literal');
      return token.value;
    }
    if (token.type === 'name') {
      this.position += 1;
      if (CONSTANTS[token.value] !== undefined) return CONSTANTS[token.value];
      const fn = FUNCTIONS[token.value];
      if (!fn || !this.peek('(')) throw new TypeError(`Unknown name "${token.value}"`);
      this.position += 1;
      this.depth += 1;
      if (this.depth > MAX_NESTING) throw new TypeError('Expression nesting limit exceeded');
      const args = [];
      if (!this.peek(')')) {
        args.push(this.expression(0));
        while (this.peek(',')) { this.position += 1; args.push(this.expression(0)); }
      }
      this.take(')');
      this.depth -= 1;
      if (args.length === 0 || args.length > 8) throw new TypeError('Invalid number of function arguments');
      if (['min', 'max'].includes(token.value)) {
        if (args.length < 1) throw new TypeError(`${token.value} requires at least one argument`);
      } else if (args.length !== (token.value === 'pow' ? 2 : 1)) {
        throw new TypeError(`${token.value} expects ${token.value === 'pow' ? 'two' : 'one'} argument(s)`);
      }
      return this.operation(fn(...args));
    }
    throw new TypeError(`Expected a number, function, or parenthesis near "${token.value || 'end'}"`);
  }
}

function calculate(expression) {
  try {
    const value = new ExpressionParser(expression).parse();
    return { ok: true, expression: String(expression).trim(), value, formatted: Number.isInteger(value) ? String(value) : Number(value.toPrecision(12)).toString() };
  } catch (error) {
    return { ok: false, error: error instanceof RangeError ? error.message : error.message || 'Invalid expression' };
  }
}

module.exports = { calculate, ExpressionParser, MAX_EXPRESSION_LENGTH, MAX_NESTING, MAX_TOKENS };
