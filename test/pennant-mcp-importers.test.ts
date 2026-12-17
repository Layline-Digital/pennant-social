/**
 * Wave 1 importer checks for Pennant MCP.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  IMPORT_MAX_BYTES,
  IMPORT_TIMEOUT_MS,
  sha256Hex,
} from '../workers/pennant-mcp/src/guardrails.ts';
import { TenantNodeDO, createSqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import {
  blueskyFeedUrl,
  chunkTranscriptCues,
  clampDelayHours,
  fetchPublic,
  fetchYoutubeCaptions,
  githubReadmeUrl,
  githubVisible,
  ingestMarkdownZip,
  ingestNotionZip,
  ingestObsidianZip,
  nostrEventsUrl,
  notesFromHoistPush,
  npubToHex,
  parseBlueskyFeed,
  parseEvernote,
  parseFeed,
  parseGithub,
  parseJsonFeed,
  parseLinkedInArchive,
  parseMastodon,
  parseNostr,
  parsePodcast,
  parseTranscriptCues,
  parseTranscriptTimestamps,
  parseTwitterArchive,
  parseWordpressPosts,
  runImport,
  runOnboardSources,
  type ImportSourceState,
} from '../workers/pennant-mcp/src/importers.ts';

function storeZip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    const name = Buffer.from(file.name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(file.data.length, 18);
    header.writeUInt32LE(file.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    parts.push(header, name, file.data);
  }
  return Buffer.concat(parts);
}

function deflateZip(name: string, data: Buffer): Buffer {
  const compressed = zlib.deflateRawSync(data);
  const fileName = Buffer.from(name);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(fileName.length, 26);
  return Buffer.concat([header, fileName, compressed]);
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP importers...');
  assert.strictEqual(IMPORT_TIMEOUT_MS, 5000);
  assert.strictEqual(IMPORT_MAX_BYTES, 5 * 1024 * 1024);
  assert.strictEqual(clampDelayHours(12), 24);
  assert.strictEqual(clampDelayHours(72), 48);
  assert.strictEqual(clampDelayHours(36), 36);

  const now = Date.parse('2026-12-13T00:00:00.000Z');
  assert.strictEqual(githubVisible(new Date(now - 60 * 60 * 1000).toISOString(), now, 24), false);
  assert.strictEqual(githubVisible(new Date(now - 49 * 60 * 60 * 1000).toISOString(), now, 24), true);
  assert.strictEqual(githubVisible(new Date(now - 30 * 60 * 60 * 1000).toISOString(), now, 36), false);
  assert.strictEqual(githubVisible(new Date(now - 47 * 60 * 60 * 1000).toISOString(), now, 48), false);

  const rss = `<?xml version="1.0"?><rss><channel><generator>Ghost 5</generator><item><title><![CDATA[Ghost post]]></title><link>https://example.com/ghost</link><description>Hello from Ghost</description><pubDate>Mon, 01 Dec 2026 00:00:00 GMT</pubDate></item></channel></rss>`;
  const ghost = parseFeed(rss, 'rss');
  assert.strictEqual(ghost[0].source, 'ghost');
  assert.strictEqual(ghost[0].title, 'Ghost post');
  const substack = parseFeed(`<rss><channel><link>https://example.substack.com/feed</link><item><title>Letter</title><content:encoded><![CDATA[<p>Substack body</p>]]></content:encoded></item></channel></rss>`, 'rss');
  assert.strictEqual(substack[0].source, 'substack');
  assert.ok(substack[0].body.includes('Substack body'));
  const atom = parseFeed(`<feed><entry><title>Atom title</title><updated>2026-12-01T00:00:00Z</updated><content>Atom body</content><link href="https://example.com/a"/></entry></feed>`, 'atom');
  assert.strictEqual(atom[0].title, 'Atom title');
  assert.ok(atom[0].body.includes('Atom body'));

  const podcastXml = `<rss><channel><item><title>Episode One</title><description>Show notes</description><pubDate>Mon, 01 Dec 2026 00:00:00 GMT</pubDate><podcast:transcript url="https://cdn.example/ep.txt" type="text/plain"/></item></channel></rss>`;
  const podcast = parsePodcast(podcastXml);
  assert.strictEqual(podcast.transcripts[0].url, 'https://cdn.example/ep.txt');
  assert.deepStrictEqual(parseTranscriptTimestamps('00:00:01 Intro\nnope\n00:01:02 Topic'), ['00:00:01 Intro', '00:01:02 Topic']);

  const bsky = parseBlueskyFeed(JSON.stringify({ feed: [{ post: { uri: 'at://did/post/1', record: { text: 'Public skeet', createdAt: '2026-12-01T00:00:00.000Z' } } }] }), 'alan.bsky.social');
  assert.strictEqual(bsky[0].body, 'Public skeet');
  assert.strictEqual(blueskyFeedUrl('@alan.bsky.social'), 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=alan.bsky.social');

  const mastodon = parseMastodon(JSON.stringify([{ id: '1', content: '<p>Hello &amp; welcome</p>', url: 'https://social.example/@ada/1', created_at: '2026-12-01T00:00:00.000Z' }]));
  assert.strictEqual(mastodon[0].body.includes('Hello & welcome'), true);
  assert.strictEqual(mastodon[0].body.includes('<p>'), false);

  const nostr = parseNostr(JSON.stringify([
    { kind: 1, content: 'short note', created_at: 1764547200, pubkey: 'abc', tags: [['t', 'deck']] },
    { kind: 30023, content: '# Long\n\nEssay', created_at: 1764547200, pubkey: 'abc', tags: [['title', 'Long essay'], ['summary', 'A public essay']] },
    { kind: 4, content: 'secret dm', created_at: 1764547200, pubkey: 'abc', tags: [] },
  ]));
  assert.strictEqual(nostr.length, 2);
  assert.strictEqual(nostr[1].title, 'Long essay');
  assert.strictEqual(nostr.some((note) => note.body.includes('secret dm')), false);

  const github = parseGithub(JSON.stringify({
    readme: '# Read me',
    readme_published_at: new Date(now - 49 * 60 * 60 * 1000).toISOString(),
    releases: [
      { tag_name: 'v1', name: 'Held', body: 'too new', published_at: new Date(now - 60 * 60 * 1000).toISOString() },
      { tag_name: 'v0', name: 'Ready', body: 'old enough', published_at: new Date(now - 49 * 60 * 60 * 1000).toISOString() },
      { tag_name: 'v9', name: 'Draft', body: 'hidden', draft: true, published_at: new Date(now - 90 * 60 * 60 * 1000).toISOString() },
    ],
    files: [{ path: 'docs/adr/0001.md', content: '# ADR\n\nUse SQLite', published_at: new Date(now - 50 * 60 * 60 * 1000).toISOString() }],
  }), now, 36);
  assert.strictEqual(github.held, 1);
  assert.ok(github.notes.some((note) => note.title === 'Ready'));
  assert.ok(github.notes.some((note) => note.tags.includes('adr')));
  assert.strictEqual(github.notes.some((note) => note.title === 'Held'), false);
  assert.strictEqual(github.notes.some((note) => note.body.includes('hidden')), false);

  const secret = Buffer.from('---\ntitle: Secret\nvisibility: private\n---\nHidden source line\n');
  const pub = Buffer.from('---\ntitle: Public page\nvisibility: public\nsummary: A public page\n---\nSee [[Secret]] and [[Secret|the note]] plus [[Public page]].\n');
  const zip = storeZip([
    { name: 'Secret.md', data: secret },
    { name: 'Public.md', data: pub },
  ]);
  const snapshot = Buffer.from(zip);
  const ingested = ingestMarkdownZip(zip);
  assert.ok(snapshot.equals(Buffer.from(zip)));
  assert.strictEqual(ingested.notes.length, 1);
  assert.strictEqual(ingested.notes[0].body.includes('[[Secret]]'), false);
  assert.ok(ingested.notes[0].body.includes('the note'));
  assert.ok(ingested.notes[0].body.includes('[[Public page]]'));
  assert.strictEqual(ingested.notes[0].body.includes('Hidden source line'), false);
  const deflated = ingestMarkdownZip(deflateZip('Note.md', Buffer.from('---\ntitle: Deflated\nvisibility: public\n---\n# Deflated\n\nPlain text\n')));
  assert.strictEqual(deflated.notes[0].title, 'Deflated');

  const hoist = notesFromHoistPush({
    source: 'pennant-hoist',
    notes: [
      { title: 'From Hoist', body: 'pushed' },
      { title: 'Seeded', body: 'kept', source: 'seed' },
    ],
  }, '2026-12-13T00:00:00.000Z');
  assert.strictEqual(hoist[0].source, 'pennant-hoist');
  assert.strictEqual(hoist[1].source, 'seed');
  assert.throws(() => notesFromHoistPush({ source: 'other', notes: [] }, '2026-12-13T00:00:00.000Z'), /Pennant Hoist/);

  let fetches = 0;
  const state: ImportSourceState = { id: 'pod', kind: 'podcast', url: 'https://cdn.example/feed.xml', etag: null, failures: 0, paused: false };
  const first = await runImport(state, {
    nowMs: now,
    fetchImpl: async (input, init) => {
      fetches += 1;
      const url = String(input);
      if (url.endsWith('/feed.xml')) {
        return new Response(podcastXml, { status: 200, headers: { etag: 'W/"pod"', 'content-type': 'application/xml' } });
      }
      assert.strictEqual(init?.signal instanceof AbortSignal, true);
      return new Response('00:00:01 Intro\n00:01:02 Topic\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
  });
  assert.ok(first.notes[0].body.includes('00:01:02 Topic'));
  assert.strictEqual(first.state.etag, 'W/"pod"');
  const second = await runImport(first.state, {
    nowMs: now,
    fetchImpl: async (input, init) => {
      fetches += 1;
      assert.strictEqual(new Headers(init?.headers).get('if-none-match'), 'W/"pod"');
      return new Response(null, { status: 304, headers: { etag: 'W/"pod"' } });
    },
  });
  assert.strictEqual(second.skipped, true);
  assert.strictEqual(second.notes.length, 0);

  let failedCalls = 0;
  let failed = { ...state, id: 'fail', url: 'https://cdn.example/fail.xml', kind: 'rss' as const };
  for (let i = 0; i < 3; i += 1) {
    const result = await runImport(failed, {
      nowMs: now,
      fetchImpl: async () => {
        failedCalls += 1;
        return new Response('nope', { status: 200, headers: { 'content-type': 'video/mp4' } });
      },
    });
    failed = result.state;
  }
  assert.strictEqual(failed.paused, true);
  assert.strictEqual(failed.failures, 3);
  const paused = await runImport(failed, {
    nowMs: now,
    fetchImpl: async () => {
      failedCalls += 1;
      return new Response('nope');
    },
  });
  assert.strictEqual(failedCalls, 3);
  assert.strictEqual(paused.skipped, true);

  const blocked: string[] = [];
  const blockFetch = async (input: RequestInfo | URL) => {
    blocked.push(String(input));
    return new Response('no');
  };
  const urls = [
    'http://example.com/a',
    'https://127.0.0.1/a',
    'https://10.1.2.3/a',
    'https://192.168.1.9/a',
    'https://172.16.0.5/a',
    'https://169.254.169.254/latest',
    'https://localhost/a',
    'https://[::1]/a',
    'https://api.openai.com/v1/chat/completions',
  ];
  for (const url of urls) {
    await assert.rejects(() => fetchPublic(url, { fetchImpl: blockFetch }), /public HTTPS URL required|server-side model calls/);
  }
  assert.strictEqual(blocked.length, 0);
  await assert.rejects(() => fetchPublic('https://evil.example/a', {
    fetchImpl: blockFetch,
    resolveHost: async () => ['10.0.0.1'],
  }), /public HTTPS URL required/);
  assert.strictEqual(blocked.length, 0);
  await assert.rejects(() => fetchPublic('https://cdn.example/video', {
    fetchImpl: async () => new Response('nope', { headers: { 'content-type': 'audio/mpeg' } }),
  }), /audio and video/);

  await assert.rejects(() => fetchPublic('https://cdn.example/big', {
    fetchImpl: async () => new Response(new Uint8Array(IMPORT_MAX_BYTES + 1), { headers: { 'content-type': 'text/plain' } }),
  }), /5 MB/);

  await assert.rejects(() => fetchPublic('https://cdn.example/slow', {
    timeoutMs: 20,
    fetchImpl: (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
  }), /timed out/);

  assert.ok(fetches >= 2);

  assert.strictEqual(
    githubReadmeUrl('https://github.com/example/pennant'),
    'https://api.github.com/repos/example/pennant/contents/README.md',
  );
  await assert.rejects(
    () => runOnboardSources([{ kind: 'bluesky', handle: '@ada.bsky.social' }], { nowMs: now }),
    /two sources required/,
  );
  const launchZip = storeZip([{
    name: 'Launch.md',
    data: Buffer.from('---\ntitle: Launch note\nvisibility: public\nsummary: MARKDOWNWORD is public.\n---\nMARKDOWNWORD stays in the file.\n'),
  }]);
  const readme = Buffer.from('# README\n\nGITHUBWORD is public.\n').toString('base64');
  const imported = await runOnboardSources([
    { kind: 'bluesky', handle: '@ada.bsky.social' },
    { kind: 'rss', url: 'https://example.substack.com/feed' },
    { kind: 'github', url: 'https://github.com/example/pennant' },
    { kind: 'markdown', zipBase64: launchZip.toString('base64') },
  ], {
    nowMs: now,
    handle: 'ada',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('public.api.bsky.app')) {
        return new Response(JSON.stringify({ feed: [{ post: { uri: 'at://did/post/ada', record: { text: 'BLUESKYWORD from Ada', createdAt: '2026-12-01T00:00:00.000Z' } } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('substack.com')) {
        return new Response('<rss><channel><link>https://example.substack.com/feed</link><item><title>SUBSTACKWORD letter</title><content:encoded><![CDATA[<p>Letter body</p>]]></content:encoded></item></channel></rss>', { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (url.includes('api.github.com') && url.includes('README.md')) {
        return new Response(JSON.stringify({ name: 'README.md', path: 'README.md', encoding: 'base64', content: readme }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
    },
  });
  assert.deepStrictEqual(imported.ran.sort(), ['bluesky', 'github', 'markdown', 'rss']);
  assert.ok(imported.notes.some((note) => note.body.includes('BLUESKYWORD')));
  assert.ok(imported.notes.some((note) => note.title.includes('SUBSTACKWORD') && note.source === 'substack'));
  assert.ok(imported.notes.some((note) => note.body.includes('GITHUBWORD') && note.source === 'github'));
  assert.ok(imported.notes.some((note) => note.body.includes('MARKDOWNWORD') && note.source === 'markdown'));

  const node = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(new DatabaseSync(':memory:')), deleteAll: async () => undefined },
  }, { now: () => now });
  assert.strictEqual((await node.fetch(new Request('https://tenant.internal/internal/usage'))).status, 200);
  for (const note of imported.notes) node.writeNote(note);
  const started = await node.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'ada' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'start', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }));
  const startedText = await started.text();
  assert.strictEqual(started.status, 200, startedText);
  assert.ok(startedText.includes('BLUESKYWORD'), startedText);
  assert.ok(startedText.includes('SUBSTACKWORD'), startedText);
  assert.ok(startedText.includes('GITHUBWORD'), startedText);
  assert.ok(startedText.includes('MARKDOWNWORD'), startedText);
  const found = await node.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'ada' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'search', method: 'tools/call', params: { name: 'search', arguments: { query: 'GITHUBWORD' } } }),
  }));
  const foundText = await found.text();
  assert.ok(foundText.includes('GITHUBWORD'), foundText);
  assert.strictEqual(foundText.includes('MARKDOWNWORD'), false);

  assert.strictEqual(imported.sources.length, 4);
  assert.ok(imported.sources.every((item) => item.status === 'imported' && item.count >= 1));

  const medium = parseFeed('<rss><channel><link>https://medium.com/feed/@ada</link><item><title>Medium title</title><description>Medium body</description></item></channel></rss>', 'rss');
  assert.strictEqual(medium[0].source, 'medium');
  assert.ok(medium[0].body.includes('Medium body'));
  const wordpressRss = parseFeed('<rss><channel><generator>https://wordpress.org/?v=6.4</generator><item><title>WP rss</title><description>From WordPress</description></item></channel></rss>', 'rss');
  assert.strictEqual(wordpressRss[0].source, 'wordpress');
  const posts = parseWordpressPosts(JSON.stringify([{ id: 3, date: '2026-12-01T00:00:00', link: 'https://example.com/wp', title: { rendered: 'WP title' }, content: { rendered: '<p>WP body</p>' } }]));
  assert.strictEqual(posts[0].source, 'wordpress');
  assert.ok(posts[0].body.includes('WP body'));
  assert.strictEqual(posts[0].body.includes('<p>'), false);
  const jsonFeed = parseJsonFeed(JSON.stringify({ version: 'https://jsonfeed.org/version/1', items: [{ id: '1', title: 'JSON item', content_text: 'JSON body', date_published: '2026-12-01T00:00:00Z', tags: ['deck'] }] }), 'jsonfeed');
  assert.strictEqual(jsonFeed[0].title, 'JSON item');
  assert.strictEqual(jsonFeed[0].source, 'jsonfeed');

  const srt = '1\n00:00:01,000 --> 00:00:04,000\nIntro line\n\n2\n00:01:02,500 --> 00:01:06,000\nTopic line\n';
  const srtCues = parseTranscriptCues(srt);
  assert.strictEqual(srtCues[0].start, '00:00:01.000');
  assert.strictEqual(srtCues[0].end, '00:00:04.000');
  assert.strictEqual(srtCues[1].text, 'Topic line');
  const srtChunks = chunkTranscriptCues(srtCues, 24);
  assert.ok(srtChunks.length >= 2);
  assert.ok(srtChunks[0].end);
  const vttCues = parseTranscriptCues('WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello vtt\n');
  assert.strictEqual(vttCues[0].text, 'Hello vtt');
  assert.strictEqual(vttCues[0].end, '00:00:04.000');
  const jsonCues = parseTranscriptCues(JSON.stringify({ segments: [{ startTime: 1, endTime: 4.5, body: 'JSON cue' }] }));
  assert.strictEqual(jsonCues[0].text, 'JSON cue');
  assert.strictEqual(jsonCues[0].start, '00:00:01.000');
  assert.strictEqual(jsonCues[0].end, '00:00:04.500');

  const mediaCalls: string[] = [];
  const withMedia = '<rss><channel><item><title>Episode Two</title><description>Notes</description><enclosure url="https://cdn.example/ep.mp3" type="audio/mpeg"/><podcast:transcript url="https://cdn.example/ep.vtt" type="text/vtt"/></item></channel></rss>';
  const mediaRun = await runImport({ id: 'media', kind: 'podcast', url: 'https://cdn.example/show.xml', etag: null, failures: 0, paused: false }, {
    nowMs: now,
    fetchImpl: async (input) => {
      const url = String(input);
      mediaCalls.push(url);
      if (url.endsWith('/show.xml')) return new Response(withMedia, { status: 200, headers: { 'content-type': 'application/xml', etag: 'W/"show"' } });
      if (url.endsWith('.mp3')) throw new Error('audio downloaded');
      return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello from the transcript\n', { status: 200, headers: { 'content-type': 'text/vtt' } });
    },
  });
  assert.strictEqual(mediaCalls.some((url) => url.endsWith('.mp3')), false);
  assert.ok(mediaRun.notes[0].body.includes('00:00:01.000 --> 00:00:04.000'));
  assert.ok(mediaRun.notes[0].body.includes('Hello from the transcript'));
  assert.ok(mediaRun.report.reason.includes('Audio and video'));
  const mediaAgain = await runImport(mediaRun.state, {
    nowMs: now,
    fetchImpl: async (_input, init) => {
      assert.strictEqual(new Headers(init?.headers).get('if-none-match'), 'W/"show"');
      return new Response(null, { status: 304, headers: { etag: 'W/"show"' } });
    },
  });
  assert.strictEqual(mediaAgain.skipped, true);
  assert.strictEqual(mediaAgain.report.status, 'unchanged');

  const hashBody = '<rss><channel><item><title>Same</title><description>Same body</description></item></channel></rss>';
  const hashed = await runImport({
    id: 'hash',
    kind: 'rss',
    url: 'https://cdn.example/hash.xml',
    etag: null,
    contentHash: sha256Hex(hashBody),
    failures: 0,
    paused: false,
  }, {
    nowMs: now,
    fetchImpl: async () => new Response(hashBody, { status: 200, headers: { 'content-type': 'application/rss+xml' } }),
  });
  assert.strictEqual(hashed.skipped, true);
  assert.strictEqual(hashed.notes.length, 0);
  assert.ok(hashed.report.reason.includes('content hash'));

  const mastodonRss = parseFeed('<rss><channel><item><title>Toot</title><description>Hello from GoToSocial</description></item></channel></rss>', 'mastodon');
  assert.strictEqual(mastodonRss[0].source, 'mastodon');
  assert.ok(mastodonRss[0].body.includes('Hello from GoToSocial'));
  const hexKey = 'ab'.repeat(32);
  assert.strictEqual(npubToHex(hexKey), hexKey);
  const nostrUrl = nostrEventsUrl(hexKey);
  assert.ok(nostrUrl.includes('kinds=1,30023'));
  assert.ok(nostrUrl.includes(hexKey));
  const npub = 'npub1sg6plzptd64u62a878hep2kev88swjh3tw00gjsfl8f237lmu63q0uf63m';
  const npubHex = npubToHex(npub);
  assert.match(npubHex, /^[0-9a-f]{64}$/);
  assert.ok(nostrEventsUrl(npub).includes(npubHex));
  assert.throws(() => npubToHex('npub1bad'), /nostr pubkey required/);

  const tweets = storeZip([{
    name: 'data/tweets.js',
    data: Buffer.from(`window.YTD.tweets.part0 = ${JSON.stringify([{ tweet: { id_str: '9', full_text: 'Hello from X', created_at: 'Mon Dec 01 00:00:00 +0000 2026' } }])}`),
  }]);
  const tweetNotes = parseTwitterArchive(tweets);
  assert.strictEqual(tweetNotes[0].source, 'twitter');
  assert.ok(tweetNotes[0].body.includes('Hello from X'));
  const shares = storeZip([{
    name: 'Shares.csv',
    data: Buffer.from('Date,ShareCommentary,Visibility\n2026-12-01,Hello from LinkedIn,PUBLIC\n2026-12-02,Hidden post,PRIVATE\n'),
  }]);
  const linkedin = parseLinkedInArchive(shares);
  assert.strictEqual(linkedin.length, 1);
  assert.ok(linkedin[0].body.includes('Hello from LinkedIn'));
  assert.strictEqual(linkedin.some((note) => note.body.includes('Hidden post')), false);

  const vaultZip = storeZip([
    { name: 'Secret.md', data: Buffer.from('---\ntitle: Secret\nvisibility: private\n---\nHidden vault line\n') },
    { name: 'Public.md', data: Buffer.from('---\ntitle: Public vault\nvisibility: public\n---\nSee [[Secret|the page]] and [[Public vault]].\n') },
  ]);
  const vaultSnapshot = Buffer.from(vaultZip);
  const obsidian = ingestObsidianZip(vaultZip);
  assert.ok(vaultSnapshot.equals(Buffer.from(vaultZip)));
  assert.strictEqual(obsidian.notes.length, 1);
  assert.strictEqual(obsidian.notes[0].source, 'obsidian');
  assert.strictEqual(obsidian.notes[0].body.includes('[[Secret]]'), false);
  assert.ok(obsidian.notes[0].body.includes('the page'));
  const notion = ingestNotionZip(storeZip([{
    name: 'Page.md',
    data: Buffer.from('---\ntitle: Notion page\nvisibility: public\nsummary: A notion page\n---\n# Notion page\n\nExported text\n'),
  }]));
  assert.strictEqual(notion.notes[0].source, 'notion');
  assert.ok(notion.notes[0].body.includes('Exported text'));
  const enex = Buffer.from('<?xml version="1.0"?><en-export><note><title>Deck note</title><content><![CDATA[<en-note><div>Evernote body</div></en-note>]]></content><created>20261201T000000Z</created><tag>deck</tag></note><note><title>Hidden</title><content><![CDATA[<en-note>Secret</en-note>]]></content><tag>private</tag></note></en-export>');
  const evernote = parseEvernote(enex);
  assert.strictEqual(evernote.notes.length, 1);
  assert.strictEqual(evernote.notes[0].title, 'Deck note');
  assert.ok(evernote.notes[0].body.includes('Evernote body'));
  assert.strictEqual(evernote.notes.some((note) => note.body.includes('Secret')), false);
  assert.ok(Buffer.from(evernote.sourceBytes).equals(enex));

  const githubLive = await runImport({
    id: 'gh-live',
    kind: 'github',
    url: 'https://api.github.com/repos/example/pennant/contents/README.md',
    etag: null,
    failures: 0,
    paused: false,
    delayHours: 36,
  }, {
    nowMs: now,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/contents/README.md')) {
        return new Response(JSON.stringify({ name: 'README.md', encoding: 'base64', content: Buffer.from('# README\n\nLive readme').toString('base64') }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/releases')) {
        return new Response(JSON.stringify([
          { tag_name: 'v2', name: 'Too new', body: 'NEWRELEASE', published_at: new Date(now - 60 * 60 * 1000).toISOString() },
          { tag_name: 'v1', name: 'Old release', body: 'OLDRELEASE', published_at: new Date(now - 50 * 60 * 60 * 1000).toISOString() },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/example/pennant')) {
        return new Response(JSON.stringify({ pushed_at: new Date(now - 50 * 60 * 60 * 1000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/docs/adr')) {
        return new Response(JSON.stringify([{ name: '0001.md', path: 'docs/adr/0001.md', type: 'file', download_url: 'https://raw.githubusercontent.com/example/pennant/main/docs/adr/0001.md' }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('raw.githubusercontent.com')) {
        return new Response('# ADR\n\nUse SQLite for the node.\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
    },
  });
  assert.ok(githubLive.notes.some((note) => note.body.includes('Live readme')));
  assert.ok(githubLive.notes.some((note) => note.body.includes('OLDRELEASE')));
  assert.strictEqual(githubLive.notes.some((note) => note.body.includes('NEWRELEASE')), false);
  assert.ok(githubLive.notes.some((note) => note.tags.includes('adr') && note.body.includes('SQLite')));

  const blockedCaptions = await fetchYoutubeCaptions('https://www.youtube.com/watch?v=abcdefghijk', {
    fetchImpl: async (input) => {
      assert.ok(String(input).includes('/api/timedtext'));
      assert.ok(String(input).includes('v=abcdefghijk'));
      return new Response('', { status: 200, headers: { 'content-type': 'text/xml' } });
    },
  });
  assert.strictEqual(blockedCaptions.fallback, true);
  assert.strictEqual(blockedCaptions.notes.length, 0);
  assert.ok(blockedCaptions.reason.includes('captions unavailable'));
  const captions = await fetchYoutubeCaptions('https://youtu.be/abcdefghijk', {
    fetchImpl: async () => new Response('<transcript><text start="1.5" dur="2.5">Hello deck</text></transcript>', { status: 200, headers: { 'content-type': 'text/xml' } }),
  });
  assert.strictEqual(captions.fallback, false);
  assert.ok(captions.notes[0].summary.includes('-->'));
  assert.ok(captions.notes[0].body.includes('Hello deck'));
  const denied = await fetchYoutubeCaptions('https://www.youtube.com/watch?v=abcdefghijk', {
    fetchImpl: async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  assert.strictEqual(denied.fallback, true);
  assert.ok(denied.reason.includes('captions unavailable'));

  const opened = await runOnboardSources([
    { kind: 'jsonfeed', url: 'https://example.com/feed.json' },
    { kind: 'wordpress', url: 'https://blog.example' },
    { kind: 'mastodon', url: 'https://social.example/@ada' },
    { kind: 'youtube', url: 'https://www.youtube.com/watch?v=abcdefghijk' },
  ], {
    nowMs: now,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('feed.json')) {
        return new Response(JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', items: [{ id: 'j', title: 'Feed item', content_text: 'JSONFEEDWORD' }] }), { status: 200, headers: { 'content-type': 'application/feed+json', etag: 'W/"json"' } });
      }
      if (url.includes('/wp-json/wp/v2/posts')) {
        return new Response(JSON.stringify([{ id: 8, title: { rendered: 'WP word' }, content: { rendered: '<p>WORDPRESSWORD</p>' } }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('.rss')) {
        return new Response('<rss><channel><item><title>Status</title><description>MASTODONWORD</description></item></channel></rss>', { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      return new Response('', { status: 200, headers: { 'content-type': 'text/xml' } });
    },
  });
  assert.ok(opened.ran.includes('jsonfeed'));
  assert.ok(opened.ran.includes('wordpress'));
  assert.ok(opened.ran.includes('mastodon'));
  assert.ok(opened.ran.includes('youtube'));
  assert.ok(opened.notes.some((note) => note.body.includes('JSONFEEDWORD')));
  assert.ok(opened.notes.some((note) => note.body.includes('WORDPRESSWORD') && note.source === 'wordpress'));
  assert.ok(opened.notes.some((note) => note.body.includes('MASTODONWORD') && note.source === 'mastodon'));
  const youtubeReport = opened.sources.find((item) => item.kind === 'youtube');
  assert.strictEqual(youtubeReport?.status, 'fallback');
  assert.ok(youtubeReport?.reason.includes('captions unavailable'));
  assert.ok(opened.states.some((item) => item.kind === 'jsonfeed' && item.etag === 'W/"json"'));

  const files = await runOnboardSources([
    { kind: 'evernote', zipBase64: enex.toString('base64') },
    { kind: 'twitter', zipBase64: tweets.toString('base64') },
    { kind: 'linkedin', zipBase64: shares.toString('base64') },
    { kind: 'obsidian', zipBase64: vaultZip.toString('base64') },
  ], { nowMs: now });
  assert.deepStrictEqual(files.ran.sort(), ['evernote', 'linkedin', 'obsidian', 'twitter']);
  assert.ok(files.sources.every((item) => item.count >= 1 && item.status === 'imported'));

  assert.throws(() => ingestMarkdownZip(new Uint8Array(IMPORT_MAX_BYTES + 1)), /5 MB/);
  const landing = await import('node:fs');
  const page = landing.readFileSync(new URL('../sites/pennant-landing/mcp/index.html', import.meta.url), 'utf8');
  const dist = landing.readFileSync(new URL('../sites/pennant-landing/dist/mcp/index.html', import.meta.url), 'utf8');
  assert.strictEqual(page, dist);
  for (const label of ['YouTube captions', 'Evernote .enex', 'JSON Feed', 'Podcast transcript', 'Nostr npub or hex', 'X archive .zip', 'LinkedIn archive .zip', 'source-a-delay', 'source-report']) {
    assert.ok(page.includes(label), label);
  }

  console.log('[+] Pennant MCP importers passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
