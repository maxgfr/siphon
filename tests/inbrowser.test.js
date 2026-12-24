/**
 * The job runner in the tab, as the queue sees it while a download runs.
 *
 * A row shows a percentage, a time left and a warning only when the job says
 * how big the download is, so these read the job's own reports mid-download,
 * from a real (local) host. Nothing here reaches the converter: every job is
 * cancelled while it is still downloading.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { BrowserBackend, sponsorSpans, keptSpans } from '../web/inbrowser.js';

/** A host serving `routes` by path; a segment is anything else, `segmentBytes` long, after `delay` ms. */
async function host(routes, { segmentBytes, delay }) {
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://x').pathname;
    if (routes[path]) return response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(routes[path]);
    const timer = setTimeout(() => response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': segmentBytes }).end(Buffer.alloc(segmentBytes)), delay);
    response.on('close', () => clearTimeout(timer));
    return undefined;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const playlist = (count, seconds) =>
  `#EXTM3U\n#EXT-X-TARGETDURATION:${seconds}\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: count }, (_, i) => `#EXTINF:${seconds},\ns${i}.ts\n`).join('')}#EXT-X-ENDLIST\n`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a stream is sized from its playlist before a segment arrives, and a long one is warned about', async () => {
  // Two hours at 6 Mbit/s: about 5.4 GB, all of it held in memory for the
  // remux. No playlist states a size, so the job used to report none — an
  // indeterminate bar, no time left, and no "Large file" note for exactly the
  // download that most needs one.
  const server = await host({
    '/show/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nv/index.m3u8\n',
    '/show/v/index.m3u8': playlist(1200, 6),
  }, { segmentBytes: 1000, delay: 5000 });
  const backend = new BrowserBackend();
  const { id } = await backend.start(`${server.base}/show/master.m3u8`, 'video_best');
  try {
    await sleep(500);
    const early = await backend.poll(id);
    assert.equal(early.stage, 'downloading');
    assert.ok(Math.abs(early.totalBytes - 5.4e9) < 1e8, `estimated from the playlist before a segment arrives: ${early.totalBytes}`);
    assert.match(String(early.note), /Large file/);
  } finally {
    await backend.cancel(id);
    server.close();
  }
});

test('a stream with no stated bitrate is sized from its segments as they arrive', async () => {
  const server = await host({ '/show/index.m3u8': playlist(20, 6) }, { segmentBytes: 100_000, delay: 100 });
  const backend = new BrowserBackend();
  const { id } = await backend.start(`${server.base}/show/index.m3u8`, 'video_best');
  try {
    await sleep(1200);
    const state = await backend.poll(id);
    assert.equal(state.stage, 'downloading');
    assert.ok(state.progress > 0 && state.progress < 1, `progress ${state.progress}`);
    assert.equal(state.totalBytes, 2_000_000, 'twenty segments the size of the ones in so far');
    assert.ok(state.eta > 0, `a time left: ${state.eta}`);
    assert.equal(state.note, null, 'two megabytes is not worth a warning');
  } finally {
    await backend.cancel(id);
    server.close();
  }
});

test('a backend built over another keeps its jobs: saving settings does not orphan a download', async () => {
  // Saving settings builds the backend again. A fresh job table would not
  // know a download still running, whose next poll would call it gone while
  // it carried on unseen.
  const { makeBackend } = await import('../web/api.js');
  const server = await host({ '/show/index.m3u8': playlist(20, 6) }, { segmentBytes: 1000, delay: 5000 });
  const first = makeBackend({ endpoint: '', key: '', helper: { kind: 'none', label: 'this device only' } });
  const { id } = await first.start(`${server.base}/show/index.m3u8`, 'video_best');
  const second = makeBackend({ endpoint: 'https://relay.example', key: '', helper: { kind: 'relay', label: 'relay' } }, first);
  try {
    await sleep(300);
    const state = await second.poll(id);
    assert.equal(state.state, 'running', 'the running job is still known');
    assert.equal(state.stage, 'downloading');
    assert.equal(second.device.net.escape?.name, 'relay', 'and what starts next goes the new way');
  } finally {
    await second.cancel(id);
    server.close();
  }
  assert.equal(first.device.jobs.has(id), false, 'a cancel through the new backend stops it');
});

test('a list queued on this device without a probe says it is a list, not that it offered nothing', async () => {
  // Your server's yt-dlp answers a playlist or a channel with the list and no
  // formats. With a probe in hand the queue takes it one row each; queued
  // without one — two lists pasted at once, a share — it reached the planner,
  // which read the empty formats as a link with nothing to download.
  const list = {
    name: 'server',
    generic: true,
    resolve: async () => ({
      title: 'A list',
      extractor: 'youtube:tab',
      formats: [],
      playlist: { count: 2, limit: 2, entries: [{ url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'One' }, { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Two' }] },
    }),
  };
  const backend = new BrowserBackend({ resolvers: [list] });
  const { id } = await backend.start('https://www.youtube.com/playlist?list=PLxxxxxxxxxxxxxxxx', 'video_best');
  let state = await backend.poll(id);
  for (let tries = 0; state.state === 'running' && tries < 50; tries += 1) {
    await sleep(20);
    state = await backend.poll(id);
  }
  assert.equal(state.state, 'error');
  assert.match(String(state.error), /is a list/);
  assert.doesNotMatch(String(state.error), /no downloadable formats/);
});

test("SponsorBlock's answer becomes the spans to drop, overlaps joined and kept inside the video", () => {
  const answer = [
    { category: 'sponsor', actionType: 'skip', segment: [623.539, 716.021], videoDuration: 1471.101 },
    { category: 'selfpromo', actionType: 'skip', segment: [700, 730] },
    { category: 'interaction', actionType: 'skip', segment: [1460, 1500] },
    { category: 'sponsor', actionType: 'mute', segment: [100, 110] },
    { category: 'sponsor', actionType: 'skip', segment: [5, 5.2] },
  ];
  assert.deepEqual(sponsorSpans(answer, 1471.101), [[623.539, 730], [1460, 1471.101]]);
  assert.deepEqual(keptSpans([[623.539, 730], [1460, 1471.101]], 1471.101), [[0, 623.539], [730, 1460]]);
  assert.deepEqual(keptSpans([[0, 12.5]], 100), [[12.5, null]]);
  assert.deepEqual(sponsorSpans([], 100), []);
});

test('the large-file warning is said beside what the row already said, not over it', async () => {
  // It replaced the note: the sponsors cut, or why the subtitles went in the
  // video rather than beside it, were gone from a long download's row.
  const server = await host({
    '/show/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nv/index.m3u8\n',
    '/show/v/index.m3u8': playlist(1200, 6),
  }, { segmentBytes: 1000, delay: 5000 });
  const backend = new BrowserBackend();
  const { id } = await backend.start(`${server.base}/show/master.m3u8`, 'video_best', { subs: 'files' });
  try {
    await sleep(500);
    const early = await backend.poll(id);
    assert.match(String(early.note), /Large file/);
    assert.match(String(early.note), /No subtitles were offered/);
  } finally {
    await backend.cancel(id);
    server.close();
  }
});

test('a pasted list runs a few downloads at a time, and the rest wait their turn', async () => {
  // Every one used to start at once: fifty streams of a playlist, each held
  // in memory until it is converted.
  const server = await host({ '/show/index.m3u8': playlist(20, 6) }, { segmentBytes: 1000, delay: 5000 });
  const backend = new BrowserBackend();
  const ids = [];
  const stages = async () => Promise.all(ids.map(async (id) => (await backend.poll(id)).stage));
  try {
    for (let i = 0; i < 7; i += 1) ids.push((await backend.start(`${server.base}/show/index.m3u8?n=${i}`, 'video_best')).id);
    await sleep(300);
    assert.deepEqual(await stages(), [...Array(4).fill('downloading'), ...Array(3).fill('queued')]);

    // One cancelled while it waits is never started; one cancelled while it runs makes room.
    await backend.cancel(ids.splice(4, 1)[0]);
    await backend.cancel(ids.splice(0, 1)[0]);
    await sleep(300);
    assert.deepEqual(await stages(), [...Array(4).fill('downloading'), 'queued']);
  } finally {
    // The ones in line first, or each cancel would start the next.
    for (const id of ids.reverse()) await backend.cancel(id);
    server.close();
  }
});

test('a video with nothing in it fails, and is not kept as a finished one', async () => {
  const server = createServer((request, response) => response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 0 }).end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const backend = new BrowserBackend();
  const { id } = await backend.start(`http://127.0.0.1:${server.address().port}/clip.mp4`, 'video_best');
  try {
    let job;
    for (let i = 0; i < 100; i += 1) {
      job = await backend.poll(id);
      if (job.state !== 'running') break;
      await sleep(20);
    }
    assert.equal(job.state, 'error');
    assert.match(job.error, /empty file/);
    assert.equal(backend.fileUrl(id), '');
  } finally {
    await backend.cancel(id);
    server.close();
  }
});

test('a segment that comes back empty fails the stream, rather than leaving a hole in the file', async () => {
  const server = await host({ '/show/index.m3u8': playlist(3, 6), '/show/s0.ts': 'first', '/show/s2.ts': 'third' }, { segmentBytes: 0, delay: 0 });
  const backend = new BrowserBackend();
  const { id } = await backend.start(`${server.base}/show/index.m3u8`, 'video_best');
  try {
    let state;
    for (let i = 0; i < 40; i += 1) {
      state = await backend.poll(id);
      if (state.state === 'error' || state.stage === 'processing') break;
      await sleep(50);
    }
    assert.equal(state.state, 'error', `${state.state}, ${state.stage}`);
    assert.match(state.error, /segment 2 of 3 .*empty/i);
  } finally {
    await backend.cancel(id);
    server.close();
  }
});
