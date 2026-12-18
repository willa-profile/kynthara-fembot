'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ImageValidationError,
  downloadImage,
  sniffImageMime,
  validateImageUrl,
  validateMimeType,
  validateSize,
} = require('../src/images/imageValidator');
const {
  DanbooruProvider,
  ImageProviderError,
  isSafePost,
} = require('../src/images/danbooruProvider');
const {
  SafebooruProvider,
  isSafePost: isSafeSafebooruPost,
} = require('../src/images/safebooruProvider');
const { FallbackImageProvider } = require('../src/images/safebooruProvider');
const { DuplicateCache } = require('../src/images/danbooruProvider');
const { SlidingWindowLimiter } = require('../src/utils/limits');
const { buildCaption, createFemboyPicCommand } = require('../src/commands/femboypic');

const GOOD_URL = 'https://cdn.donmai.us/original/ab/cd/abcdef0123456789.jpg';

function imageBuffer(type = 'jpeg') {
  const buffer = Buffer.alloc(32);
  if (type === 'jpeg') {
    buffer[0] = 0xff; buffer[1] = 0xd8; buffer[2] = 0xff;
  } else if (type === 'png') {
    buffer[0] = 0x89; buffer[1] = 0x50; buffer[2] = 0x4e; buffer[3] = 0x47;
    buffer[4] = 0x0d; buffer[5] = 0x0a; buffer[6] = 0x1a; buffer[7] = 0x0a;
  } else if (type === 'gif') {
    buffer[0] = 0x47; buffer[1] = 0x49; buffer[2] = 0x46; buffer[3] = 0x38;
  } else if (type === 'webp') {
    buffer[0] = 0x52; buffer[1] = 0x49; buffer[2] = 0x46; buffer[3] = 0x46;
    buffer[8] = 0x57; buffer[9] = 0x45; buffer[10] = 0x42; buffer[11] = 0x50;
  }
  return buffer;
}

function fakeResponse({ status = 200, headers = {}, body = Buffer.alloc(0) } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async arrayBuffer() {
      return body;
    },
    async json() {
      return JSON.parse(body.toString('utf8'));
    },
  };
}

function post(overrides = {}) {
  return {
    id: 123456,
    rating: 'g',
    file_url: GOOD_URL,
    file_ext: 'jpg',
    image_width: 1000,
    image_height: 1200,
    tag_string: 'otoko_no_ko 1boy male_focus',
    tag_string_artist: 'some_artist',
    ...overrides,
  };
}

test('image URLs must be HTTPS on approved CDN hosts', () => {
  assert.equal(validateImageUrl(GOOD_URL), GOOD_URL);

  assert.throws(() => validateImageUrl('http://cdn.donmai.us/x.jpg'), /HTTPS/);
  assert.throws(() => validateImageUrl('https://evil.example/x.jpg'), /not approved/);
  assert.throws(() => validateImageUrl('https://cdn.donmai.us/x.svg'), /extension/);
  assert.throws(() => validateImageUrl('https://user:pass@cdn.donmai.us/x.jpg'), /credentials/);
  assert.throws(() => validateImageUrl('not a url'), /valid URL/);
});

test('MIME and size validation reject unsafe responses', () => {
  assert.equal(validateMimeType('image/jpeg; charset=binary'), 'image/jpeg');
  assert.throws(() => validateMimeType('text/html'), /Unsupported image MIME/);
  assert.throws(() => validateMimeType('image/svg+xml'), /Unsupported image MIME/);
  assert.throws(() => validateSize(11, 10), /too large/);
});

test('image bytes are sniffed instead of trusting the extension alone', () => {
  assert.equal(sniffImageMime(imageBuffer('jpeg')), 'image/jpeg');
  assert.equal(sniffImageMime(imageBuffer('png')), 'image/png');
  assert.equal(sniffImageMime(imageBuffer('gif')), 'image/gif');
  assert.equal(sniffImageMime(imageBuffer('webp')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('<html>hello</html>')), null);
});

test('downloadImage accepts a valid image and rejects MIME mismatch', async () => {
  const body = imageBuffer('jpeg');
  const image = await downloadImage(GOOD_URL, {
    fetchImpl: async () => fakeResponse({
      headers: { 'content-type': 'image/jpeg', 'content-length': String(body.length) },
      body,
    }),
  });

  assert.equal(image.contentType, 'image/jpeg');
  assert.equal(image.size, body.length);

  await assert.rejects(
    () => downloadImage(GOOD_URL, {
      fetchImpl: async () => fakeResponse({
        headers: { 'content-type': 'image/png' },
        body,
      }),
    }),
    /MIME mismatch/,
  );
});

test('downloadImage rejects oversized files and unsafe redirects', async () => {
  await assert.rejects(
    () => downloadImage(GOOD_URL, {
      maxBytes: 10,
      fetchImpl: async () => fakeResponse({
        headers: { 'content-type': 'image/jpeg', 'content-length': '500' },
        body: imageBuffer('jpeg'),
      }),
    }),
    /too large/,
  );

  await assert.rejects(
    () => downloadImage(GOOD_URL, {
      fetchImpl: async () => fakeResponse({
        status: 302,
        headers: { location: 'https://evil.example/x.jpg' },
      }),
    }),
    /not approved/,
  );
});

test('downloadImage rejects non-image responses', async () => {
  await assert.rejects(
    () => downloadImage(GOOD_URL, {
      fetchImpl: async () => fakeResponse({
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<html></html>'),
      }),
    }),
    /Unsupported image MIME/,
  );
});

test('only General-rated posts without banned tags are accepted', () => {
  assert.equal(isSafePost(post()), true);
  assert.equal(isSafePost(post({ rating: 's' })), false);
  assert.equal(isSafePost(post({ rating: 'q' })), false);
  assert.equal(isSafePost(post({ rating: 'e' })), false);
  assert.equal(isSafePost(post({ tag_string: 'otoko_no_ko loli' })), false);
  assert.equal(isSafePost(post({ tag_string: 'otoko_no_ko shota' })), false);
  assert.equal(isSafePost(post({ is_banned: true })), false);
  assert.equal(isSafePost(post({ file_url: 'http://cdn.donmai.us/x.jpg' })), false);
  assert.equal(isSafePost(post({ file_ext: 'svg' })), false);
});

test('Danbooru search always includes rating:g and random=true', () => {
  const provider = new DanbooruProvider({ fetchImpl: async () => fakeResponse() });
  const url = new URL(provider.buildSearchUrl('otoko_no_ko rating:g'));

  assert.equal(url.searchParams.get('tags'), 'otoko_no_ko rating:g');
  assert.equal(url.searchParams.get('random'), 'true');
  assert.equal(url.searchParams.get('limit'), '20');
});

test('duplicate prevention returns a different safe post when possible', async () => {
  const safeOne = post({ id: 1 });
  const safeTwo = post({ id: 2 });
  const explicit = post({ id: 3, rating: 'e' });

  const provider = new DanbooruProvider({
    fetchImpl: async () => fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify([explicit, safeOne, safeTwo])),
    }),
    rng: () => 0,
    maxAttempts: 1,
  });

  const first = await provider.fetchRandom();
  const second = await provider.fetchRandom();

  assert.ok(first && second);
  assert.notEqual(first.id, second.id);
  assert.match(first.postUrl, /danbooru\.donmai\.us\/posts\/1/);
  assert.equal(first.artist, 'some artist');
  assert.equal(first.rating, 'g');
});

test('provider returns null when no safe post matches and reports API failures', async () => {
  const emptyProvider = new DanbooruProvider({
    fetchImpl: async () => fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify([post({ rating: 'e' })])),
    }),
    maxAttempts: 1,
  });
  assert.equal(await emptyProvider.fetchRandom(), null);

  const failingProvider = new DanbooruProvider({
    fetchImpl: async () => {
      throw new Error('fetch failed');
    },
    maxAttempts: 1,
  });
  await assert.rejects(() => failingProvider.fetchRandom(), ImageProviderError);
});

function safebooruPost(overrides = {}) {
  return {
    id: 7158650,
    rating: 'safe',
    file_url: 'https://safebooru.org/images/592/ef1f26a5da122e11518d565610b644a3.jpeg',
    width: 592,
    height: 661,
    owner: 'gigi_sfw',
    tags: '1boy femboy otoko_no_ko male_focus',
    ...overrides,
  };
}

test('Safebooru keeps rating:safe in every search and normalises safe posts', async () => {
  const urls = [];
  const provider = new SafebooruProvider({
    fetchImpl: async (input) => {
      urls.push(String(input));
      return fakeResponse({
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([safebooruPost()])),
      });
    },
    rng: () => 0,
    maxAttempts: 1,
  });

  const result = await provider.fetchRandom();

  assert.match(urls[0], /rating%3Asafe/);
  assert.equal(result.id, '7158650');
  assert.equal(result.rating, 'safe');
  assert.equal(result.artist, 'gigi_sfw');
  assert.equal(result.artistLabel, 'Загрузил(а)');
  assert.equal(result.sourceName, 'Safebooru');
  assert.match(result.postUrl, /safebooru\.org\/index\.php\?page=post&s=view&id=7158650/);
});

test('Safebooru rejects non-safe ratings, banned tags and unapproved hosts', () => {
  assert.equal(isSafeSafebooruPost(safebooruPost()), true);
  assert.equal(isSafeSafebooruPost(safebooruPost({ rating: 'questionable' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ rating: 'explicit' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ tags: 'femboy loli' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ tags: 'femboy shota' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ file_url: 'https://evil.example/x.jpg' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ file_url: 'https://safebooru.org/x.svg' })), false);
  assert.equal(isSafeSafebooruPost(safebooruPost({ id: 0 })), false);
});

test('the fallback provider tries providers in order and returns the first safe result', async () => {
  const calls = [];
  const first = {
    name: 'first',
    async fetchRandom() {
      calls.push('first');
      throw new Error('down');
    },
  };
  const second = {
    name: 'second',
    async fetchRandom() {
      calls.push('second');
      return { id: 'ok' };
    },
  };
  const third = {
    name: 'third',
    async fetchRandom() {
      calls.push('third');
      return { id: 'never' };
    },
  };

  const provider = new FallbackImageProvider([first, second, third]);
  const result = await provider.fetchRandom();

  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(result.id, 'ok');
});

test('the fallback provider reports failure only when every provider fails', async () => {
  const provider = new FallbackImageProvider([
    { name: 'a', async fetchRandom() { throw new ImageProviderError('a down', 'PROVIDER_HTTP_ERROR'); } },
    { name: 'b', async fetchRandom() { throw new ImageProviderError('b down', 'PROVIDER_HTTP_ERROR'); } },
  ]);

  await assert.rejects(() => provider.fetchRandom(), ImageProviderError);
});

test('the fallback provider returns null when no provider has a safe post', async () => {
  const provider = new FallbackImageProvider([
    { name: 'a', async fetchRandom() { return null; } },
    { name: 'b', async fetchRandom() { return null; } },
  ]);

  assert.equal(await provider.fetchRandom(), null);
});

test('duplicate cache evicts the oldest entry', () => {
  const cache = new DuplicateCache({ maxSize: 2 });
  assert.equal(cache.add(1), true);
  assert.equal(cache.add(2), true);
  assert.equal(cache.add(1), false);
  assert.equal(cache.add(3), true);
  assert.equal(cache.has(1), false);
  assert.equal(cache.has(2), true);
  assert.equal(cache.has(3), true);
});

test('global rate limiter enforces a sliding window', () => {
  let time = 0;
  const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 100, now: () => time });

  assert.equal(limiter.tryConsume('global'), true);
  assert.equal(limiter.tryConsume('global'), true);
  assert.equal(limiter.tryConsume('global'), false);
  time = 101;
  assert.equal(limiter.tryConsume('global'), true);
});

test('caption includes the source link, artist and SFW rating', () => {
  const caption = buildCaption({
    postUrl: 'https://danbooru.donmai.us/posts/123',
    artist: 'some artist',
    ratingLabel: 'General (G)',
  });

  assert.match(caption, /Ня!/);
  assert.match(caption, /danbooru\.donmai\.us\/posts\/123/);
  assert.match(caption, /some artist/);
  assert.match(caption, /General \(G\)/);
  assert.match(caption, /не фотография реального человека/);
});

function fakeInteraction(userId = 'user-1') {
  const replies = [];
  const edits = [];
  return {
    user: { id: userId },
    deferred: false,
    replied: false,
    inGuild: () => true,
    async deferReply() {
      this.deferred = true;
    },
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return payload;
    },
    async editReply(payload) {
      edits.push(payload);
      return payload;
    },
    replies,
    edits,
  };
}

function makeCommand({ providerCalls, settings = {} } = {}) {
  let calls = 0;
  const provider = {
    async fetchRandom() {
      calls += 1;
      providerCalls.value = calls;
      return {
        id: '123',
        imageUrl: GOOD_URL,
        postUrl: 'https://danbooru.donmai.us/posts/123',
        artist: 'some artist',
        rating: 'g',
        ratingLabel: 'General (G)',
        fileExt: 'jpg',
      };
    },
  };

  const command = createFemboyPicCommand({
    provider,
    settings: {
      imageUserCooldownMs: 60_000,
      imageGlobalLimit: 5,
      imageGlobalWindowMs: 60_000,
      imageTimeoutMs: 1000,
      imageMaxBytes: 1000,
      ...settings,
    },
    downloadImageImpl: async () => ({
      buffer: imageBuffer('jpeg'),
      contentType: 'image/jpeg',
    }),
  });

  return command;
}

test('the image command enforces per-user cooldowns', async () => {
  const providerCalls = { value: 0 };
  const command = makeCommand({ providerCalls });

  const first = fakeInteraction('same-user');
  await command.execute(first);
  assert.equal(providerCalls.value, 1);

  const second = fakeInteraction('same-user');
  await command.execute(second);
  assert.equal(providerCalls.value, 1, 'provider must not be called during cooldown');
  assert.match(second.replies[0].content, /подожди/);
});

test('the image command enforces a global limit', async () => {
  const providerCalls = { value: 0 };
  const command = makeCommand({ providerCalls, settings: { imageGlobalLimit: 1 } });

  const first = fakeInteraction('user-a');
  await command.execute(first);

  const second = fakeInteraction('user-b');
  await command.execute(second);

  assert.equal(providerCalls.value, 1);
  assert.match(second.replies[0].content, /слишком много/);
});

test('the image command sends a validated attachment with attribution', async () => {
  const providerCalls = { value: 0 };
  const command = makeCommand({ providerCalls });

  const interaction = fakeInteraction('attached-user');
  await command.execute(interaction);

  assert.equal(interaction.edits.length, 1);
  const payload = interaction.edits[0];
  assert.equal(payload.files.length, 1);
  assert.match(payload.content, /danbooru\.donmai\.us\/posts\/123/);
  assert.match(payload.content, /some artist/);
});

test('the image command reports when no suitable image is found', async () => {
  const command = createFemboyPicCommand({
    provider: { async fetchRandom() { return null; } },
    settings: { imageUserCooldownMs: 0, imageGlobalLimit: 5, imageGlobalWindowMs: 60_000 },
    downloadImageImpl: async () => {
      throw new Error('must not download');
    },
  });

  const interaction = fakeInteraction('no-image-user');
  await command.execute(interaction);

  assert.equal(interaction.edits.length, 1);
  assert.match(interaction.edits[0].content, /не нашла подходящую SFW-картинку/);
  assert.match(interaction.edits[0].content, /фильтры я не ослабляю/);
});

test('the image command reports a download failure without relaxing filters', async () => {
  const command = createFemboyPicCommand({
    provider: {
      async fetchRandom() {
        return {
          id: '9',
          imageUrl: GOOD_URL,
          postUrl: 'https://danbooru.donmai.us/posts/9',
          artist: 'some artist',
          rating: 'g',
          ratingLabel: 'General (G)',
          fileExt: 'jpg',
        };
      },
    },
    settings: { imageUserCooldownMs: 0, imageGlobalLimit: 5, imageGlobalWindowMs: 60_000 },
    downloadImageImpl: async () => {
      throw new Error('network down');
    },
  });

  const interaction = fakeInteraction('failed-download-user');
  await command.execute(interaction);

  assert.equal(interaction.edits.length, 1);
  assert.match(interaction.edits[0].content, /не получилось достать картинку/);
});
