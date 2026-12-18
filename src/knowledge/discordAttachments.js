'use strict';

const path = require('node:path');

const MAX_ATTACHMENT_BYTES = 128 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx',
  '.py', '.java', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.go', '.rs', '.php',
  '.rb', '.swift', '.kt', '.kts', '.sql', '.html', '.css', '.sh',
]);
const ALLOWED_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const EXTENSION_TO_MEDIA = Object.freeze({ '.json': 'application/json', '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.css': 'text/css' });

function safeAttachmentName(value) {
  const raw = String(value ?? 'document.txt');
  if (raw.includes('/') || raw.includes('\\') || raw === '.' || raw === '..' || raw.includes('..')) {
    throw new TypeError('Attachment filename must be a simple basename without path traversal');
  }
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'document.txt';
}

function validateAttachmentMetadata(attachment, maxBytes = MAX_ATTACHMENT_BYTES) {
  if (!attachment || typeof attachment !== 'object') throw new TypeError('Discord attachment metadata is missing');
  const filename = safeAttachmentName(attachment.name);
  const extension = path.posix.extname(filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) throw new TypeError('Unsupported document type. Use TXT, Markdown, JSON, or a supported source-code extension.');
  if (Number.isFinite(Number(attachment.size)) && Number(attachment.size) > maxBytes) throw new RangeError(`Attachment exceeds ${maxBytes} bytes`);
  const url = new URL(String(attachment.url ?? ''));
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || url.port || url.username || url.password || !/^\/(?:attachments|ephemeral-attachments)\//.test(url.pathname)) {
    throw new TypeError('Attachment URL is not an approved Discord CDN attachment URL');
  }
  return { filename, extension, url, sizeBytes: Number(attachment.size) || null };
}

async function readBodyLimited(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new RangeError(`Attachment exceeds ${maxBytes} bytes`);
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RangeError(`Attachment exceeds ${maxBytes} bytes`);
        }
        parts.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(parts, size);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) throw new RangeError(`Attachment exceeds ${maxBytes} bytes`);
  return buffer;
}

async function downloadDiscordTextAttachment(attachment, {
  maxBytes = MAX_ATTACHMENT_BYTES,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch API unavailable');
  const metadata = validateAttachmentMetadata(attachment, maxBytes);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(500, Math.min(15_000, Number(timeoutMs) || 8000)));
  try {
    const response = await fetchImpl(metadata.url, { method: 'GET', redirect: 'error', signal: controller.signal, headers: { accept: 'text/plain, application/json, text/markdown, text/*;q=0.8, application/octet-stream;q=0.5' } });
    if (!response.ok) throw new Error(`Attachment download failed with HTTP ${response.status}`);
    const declaredType = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (declaredType && !declaredType.startsWith('text/') && !['application/json', 'application/octet-stream', ''].includes(declaredType)) {
      throw new TypeError('Attachment content type is not textual');
    }
    const bytes = await readBodyLimited(response, maxBytes);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new TypeError('Attachment is not valid UTF-8 text'); }
    if (text.includes('\0') || /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw new TypeError('Attachment contains binary or unsupported control data');
    }
    if (!text.trim()) throw new TypeError('Attachment is empty');
    if (metadata.extension === '.json') {
      try { JSON.parse(text); } catch { throw new TypeError('File has a .json extension but its contents are not valid JSON'); }
    }
    const mediaType = EXTENSION_TO_MEDIA[metadata.extension] ?? (declaredType.startsWith('text/') ? declaredType : 'text/plain');
    return {
      filename: metadata.filename,
      fileType: metadata.extension.slice(1),
      mediaType,
      sizeBytes: bytes.length,
      text,
    };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Attachment download timed out');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { ALLOWED_EXTENSIONS, MAX_ATTACHMENT_BYTES, downloadDiscordTextAttachment, safeAttachmentName, validateAttachmentMetadata };
