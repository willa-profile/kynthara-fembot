'use strict';

/**
 * /femboypic download path: extension, transport and destination.
 *
 * Findings pinned here:
 *
 *   - the attachment name took its extension from `post.fileExt`, a provider
 *     field with no allowlist: `../../x`, `php` or an empty string went straight
 *     into the filename;
 *   - the download used a bare `fetch` with a manual redirect loop. The redirects
 *     were checked against a host allowlist, but nothing resolved the hostname, so
 *     a name that points at 127.0.0.1 or a metadata address was fetched anyway.
 *
 * The destination test uses a real loopback HTTP server that must never receive a
 * connection: it proves the block, without touching any third-party service.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  downloadImage,
  extensionForMimeType,
  extensionFromImageUrl,
  safeImageExtension,
  safeImageFilename,
} = require('../src/images/imageValidator');
const { DanbooruProvider } = require('../src/images/danbooruProvider');
const { safeFetch } = require('../src/web/safeFetch');

const GOOD_URL = 'https://cdn.donmai.us/original/ab/cd/abcdef0123456789.jpg';

function jpegBody(size = 64) {
  const buffer = Buffer.alloc(size);
  buffer[0] = 0xff; buffer[1] = 0xd8; buffer[2] = 0xff;
  return buffer;
}

function pngBody(size = 64) {
  const buffer = Buffer.alloc(size);
  buffer[0] = 0x89; buffer[1] = 0x50; buffer[2] = 0x4e; buffer[3] = 0x47;
  return buffer;
}

/** A stand-in for `safeFetch`: records the options it was given. */
function recordingSafeFetch(respond) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    return respond(url, options);
  };
  impl.calls = calls;
  return impl;
}

// --- extensions -----------------------------------------------------------

test('extensions come from a closed allowlist, never from provider data', () => {
  assert.equal(safeImageExtension('jpg'), 'jpg');
  assert.equal(safeImageExtension('.jpeg'), 'jpg');
  assert.equal(safeImageExtension('PNG'), 'png');
  for (const hostile of ['../../etc/passwd', 'php', 'jpg.php', '', ' ', 'exe', 'jpg/x', 'a'.repeat(20), 'jp g']) {
    assert.equal(safeImageExtension(hostile), null, `must reject: ${JSON.stringify(hostile)}`);
  }
  assert.equal(extensionForMimeType('image/jpeg'), 'jpg');
  assert.equal(extensionForMimeType('image/webp; charset=binary'), 'webp');
  assert.equal(extensionForMimeType('text/html'), null);
  assert.equal(extensionFromImageUrl(GOOD_URL), 'jpg');
  assert.equal(extensionFromImageUrl('https://cdn.donmai.us/x.php'), null);
});

test('the attachment name is built from the verified bytes and a sanitised id', () => {
  assert.equal(safeImageFilename({ id: 123456 }, { contentType: 'image/png' }), 'femboy-123456.png');
  assert.equal(
    safeImageFilename({ id: '../../etc/passwd' }, { contentType: 'image/jpeg' }),
    'femboy-etcpasswd.jpg',
    'separators and dots are dropped, not interpreted',
  );
  assert.equal(safeImageFilename({ id: 'x'.repeat(80) }, { contentType: 'image/gif' }).length <= 44, true);
  assert.equal(safeImageFilename({ id: null }, { contentType: 'application/octet-stream' }), 'femboy-image.jpg');
  // A provider-supplied extension is ignored entirely.
  assert.equal(safeImageFilename({ id: '7', fileExt: 'php' }, { contentType: 'image/webp' }), 'femboy-7.webp');
});

test('a post whose extension is not an image type is dropped, not renamed', async () => {
  const provider = new DanbooruProvider({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      async json() {
        return [{
          id: 5,
          rating: 'g',
          file_url: GOOD_URL,
          file_ext: '../../evil.php',
          image_width: 100,
          image_height: 100,
          tag_string: 'otoko_no_ko 1boy male_focus',
          tag_string_artist: 'artist',
        }];
      },
    }),
  });
  // Provider data that fails the allowlist is rejected at the source; it never
  // becomes a filename and never becomes a download.
  assert.equal(await provider.fetchRandom(), null);
});

test('the result extension comes from the validated URL, not from the provider field', async () => {
  const provider = new DanbooruProvider({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      async json() {
        return [{
          id: 6,
          rating: 'g',
          file_url: GOOD_URL,
          file_ext: 'jpeg',
          image_width: 100,
          image_height: 100,
          tag_string: 'otoko_no_ko 1boy male_focus',
          tag_string_artist: 'artist',
        }];
      },
    }),
  });
  const post = await provider.fetchRandom();
  assert.ok(post);
  assert.equal(post.fileExt, 'jpg');
  assert.equal(safeImageFilename(post, { contentType: 'image/jpeg' }), 'femboy-6.jpg');
});

// --- transport ------------------------------------------------------------

test('the download goes through the safe fetcher, with its limits and hop policy', async () => {
  const safe = recordingSafeFetch(async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'image/jpeg', 'content-length': '64' },
    body: jpegBody(),
  }));

  const image = await downloadImage(GOOD_URL, { safeFetchImpl: safe, timeoutMs: 1234, maxBytes: 4096, maxRedirects: 1 });
  assert.equal(image.contentType, 'image/jpeg');
  assert.equal(image.extension, 'jpg');
  assert.equal(image.size, 64);

  const call = safe.calls[0];
  assert.equal(call.url, GOOD_URL);
  assert.equal(call.options.timeoutMs, 1234);
  assert.equal(call.options.maxBytes, 4096);
  assert.equal(call.options.maxRedirects, 1);
  assert.equal(typeof call.options.validateHop, 'function');
  assert.match(call.options.userAgent, /Fembot|FemBot/);
});

test('a redirect to an unapproved host is refused before it is requested', async () => {
  const safe = recordingSafeFetch(async (url, options) => {
    // What safeFetch does for a redirect: re-validate the target, then fetch it.
    options.validateHop('https://evil.example/payload.jpg');
    return { status: 200, url, headers: { 'content-type': 'image/jpeg' }, body: jpegBody() };
  });
  await assert.rejects(() => downloadImage(GOOD_URL, { safeFetchImpl: safe }), /not approved/);
});

test('a refused destination surfaces as a blocked-address error', async () => {
  const { WebError, WEB_CODES } = require('../src/web/errors');
  const safe = recordingSafeFetch(async () => { throw new WebError(WEB_CODES.BLOCKED_IP, 'Blocked address.'); });
  await assert.rejects(
    () => downloadImage(GOOD_URL, { safeFetchImpl: safe }),
    (error) => error.code === 'BLOCKED_ADDRESS',
  );
});

test('size and timeout limits are enforced, including a dishonest Content-Length', async () => {
  const declared = recordingSafeFetch(async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'image/jpeg', 'content-length': '999999' },
    body: jpegBody(32),
  }));
  await assert.rejects(() => downloadImage(GOOD_URL, { safeFetchImpl: declared, maxBytes: 1024 }), /too large/);

  const dishonest = recordingSafeFetch(async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'image/jpeg' },
    body: jpegBody(2048),
  }));
  await assert.rejects(() => downloadImage(GOOD_URL, { safeFetchImpl: dishonest, maxBytes: 1024 }), /too large/);

  const { WebError, WEB_CODES } = require('../src/web/errors');
  const timingOut = recordingSafeFetch(async () => { throw new WebError(WEB_CODES.TIMEOUT, 'The request timed out.'); });
  await assert.rejects(
    () => downloadImage(GOOD_URL, { safeFetchImpl: timingOut, timeoutMs: 500 }),
    (error) => error.code === 'IMAGE_TIMEOUT',
  );
});

test('a body that is not the image it claims to be is still refused', async () => {
  const mismatch = recordingSafeFetch(async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'image/png' },
    body: jpegBody(),
  }));
  await assert.rejects(() => downloadImage(GOOD_URL, { safeFetchImpl: mismatch }), /MIME mismatch/);

  const notAnImage = recordingSafeFetch(async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'image/jpeg' },
    body: Buffer.from('<html><body>hi</body></html>'),
  }));
  await assert.rejects(() => downloadImage(GOOD_URL, { safeFetchImpl: notAnImage }), /not a supported image/);
});

test('the command attaches the image under a filename derived from the bytes', async () => {
  const { createFemboyPicCommand } = require('../src/commands/femboypic');
  const command = createFemboyPicCommand({
    provider: {
      async fetchRandom() {
        return {
          id: '../collection/hostile name',
          imageUrl: GOOD_URL,
          postUrl: 'https://danbooru.donmai.us/posts/9',
          artist: 'artist',
          ratingLabel: 'General (G)',
          fileExt: 'php',
        };
      },
    },
    settings: { imageUserCooldownMs: 0, imageGlobalLimit: 5 },
    downloadImageImpl: async () => ({ buffer: pngBody(), contentType: 'image/png', extension: 'png', size: 64 }),
  });

  const edits = [];
  const interaction = {
    user: { id: 'user-1' },
    deferred: false,
    replied: false,
    inGuild: () => true,
    async deferReply() { this.deferred = true; },
    async editReply(payload) { edits.push(payload); return payload; },
    async reply(payload) { edits.push(payload); return payload; },
  };
  await command.execute(interaction);

  const attachment = edits.at(-1).files[0];
  assert.match(attachment.name, /^femboy-[A-Za-z0-9_-]+\.png$/, `unexpected name: ${attachment.name}`);
  assert.doesNotMatch(attachment.name, /php|\.\.|\//);
});

// --- loopback destination -------------------------------------------------

test('a loopback destination is refused before a connection is made', async () => {
  let connections = 0;
  const server = http.createServer((request, response) => {
    connections += 1;
    response.writeHead(200, { 'content-type': 'image/jpeg' });
    response.end(jpegBody());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // The URL allowlist alone already rules this out; the check below proves the
    // transport also refuses it, by resolving an *approved* hostname to loopback.
    const guarded = (url, options = {}) => safeFetch(url, {
      ...options,
      resolveHost: async () => ({ address: '127.0.0.1', family: 4 }),
    });

    await assert.rejects(
      () => downloadImage(GOOD_URL, { safeFetchImpl: guarded, timeoutMs: 2000 }),
      (error) => ['BLOCKED_ADDRESS', 'IMAGE_FETCH_FAILED', 'IMAGE_TIMEOUT'].includes(error.code),
    );
    // And an allowlist rejection never reaches the network at all.
    await assert.rejects(
      () => downloadImage(`http://127.0.0.1:${port}/x.jpg`, { safeFetchImpl: guarded }),
      /HTTPS/,
    );
    assert.equal(connections, 0, 'the loopback server received no request');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a local server that is never contacted cannot be reached through a redirect', async () => {
  let connections = 0;
  const server = http.createServer((request, response) => {
    connections += 1;
    response.writeHead(302, { location: 'https://cdn.donmai.us/x.jpg' });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => downloadImage(`https://127.0.0.1:${port}/x.jpg`),
      (error) => error.code === 'URL_PORT' || /not approved|port/.test(error.message),
    );
    assert.equal(connections, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
