/**
 * The page's own state: what it saves, what it brings back, what it says.
 *
 * Most of it is about the page open twice. Every tab shares one storage and
 * none knows of the others, so each of these was one tab undoing another.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { noStorage, openPage, storage, until } from './app-page.js';

const HERE = { kind: 'none', label: 'this device only' };
const SERVER = { kind: 'siphon', label: 'yt-dlp', ffmpeg: true };
const settings = (more = {}) => ({ endpoint: '', helper: HERE, preset: 'video_best', subs: 'off', subLangs: 'en', keyed: false, ...more });
const row = (at, more = {}) => ({ key: `${at}-abc-0`, url: `https://cdn.example/${at}.mp4`, title: `Film ${at}`, preset: 'video_best', state: 'done', filename: `Film ${at}.mp4`, ...more });
const idle = () => new Promise((resolve) => setTimeout(resolve, 60));
/** A backend whose jobs are what `jobs` says of them, by id. */
const jobs = (table) => ({
  poll: async (id) => {
    if (!table[id]) throw new Error('No such download.');
    return table[id];
  },
});

async function tabs(options, run) {
  const pages = [];
  try {
    for (const option of options) pages.push(await openPage(option));
    await idle();
    await run(...pages);
  } finally {
    for (const page of pages) page.leave();
  }
}

test('a preference that does not fit leaves the settings another tab saved as they are', async () => {
  const localStorage = storage({ 'siphon:settings': settings() });
  await tabs([{ localStorage }], async (page) => {
    localStorage.setItem('siphon:settings', JSON.stringify({ ...localStorage.json('siphon:settings'), endpoint: 'https://own.example', helper: SERVER, keyed: true }));
    localStorage.room = localStorage.size();
    page.savePreference({ subLangs: 'en,fr' });
    const kept = localStorage.json('siphon:settings');
    assert.equal(kept.helper.kind, 'siphon');
    assert.equal(kept.endpoint, 'https://own.example');
  });
});

test('a change in the settings of one tab keeps the server another tab set', async () => {
  const localStorage = storage({ 'siphon:settings': settings() });
  const secrets = { key: '' };
  const detectEndpoint = async (address) => (address ? SERVER : HERE);
  await tabs([{ localStorage, secrets, detectEndpoint }, { localStorage, secrets, detectEndpoint }], async (one, two) => {
    one.saveSheet({ endpoint: 'https://own.example', endpointKey: 'a-key' });
    await until('the server is saved with its key', () => localStorage.json('siphon:settings').keyed);
    two.hear('siphon:settings');
    await idle();
    two.saveSheet({ optRate: '5M' });
    await until('the option is saved', () => localStorage.json('siphon:settings').ytdlp?.rateLimit === '5M');
    const kept = localStorage.json('siphon:settings');
    assert.equal(kept.endpoint, 'https://own.example');
    assert.equal(kept.helper.kind, 'siphon');
    assert.equal(kept.keyed, true);
    assert.equal(secrets.key, 'a-key');
  });
});

test('a download started while a first visit looks for a server is still there after', async () => {
  let found;
  const looking = new Promise((resolve) => {
    found = resolve;
  });
  const backend = { start: async () => ({ kind: 'job', id: 'b-1-a' }), ...jobs({ 'b-1-a': { state: 'running', stage: 'downloading', progress: 0.5 } }) };
  await tabs([{ localStorage: noStorage(), backend, detectEndpoint: () => looking }], async (page) => {
    await page.enqueueOne('https://cdn.example/a.mp4');
    const [entry] = page.rows();
    found(HERE);
    await idle();
    assert.deepEqual(page.rows().map((item) => item.key), [entry.key]);
    assert.equal(page.rows()[0], entry, 'the row being followed, not a copy of it');
  });
});

test('a list cleared in one tab does not come back when another saves', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [row(2, { id: 's2' }), row(1, { id: 's1' })] });
  const backend = {
    start: async () => ({ kind: 'job', id: 's3' }),
    ...jobs({ s1: { state: 'done' }, s2: { state: 'done' }, s3: { state: 'running', stage: 'downloading' } }),
  };
  await tabs([{ localStorage, backend }, { localStorage, backend }], async (one, two) => {
    one.clear();
    await two.enqueueOne('https://cdn.example/new.mp4');
    assert.deepEqual(localStorage.json('siphon:queue').map((item) => item.url), ['https://cdn.example/new.mp4']);
  });
});

test('but a download this tab is making stays, whatever another tab clears', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [] });
  const table = { 'b-1-a': { state: 'running', stage: 'downloading', progress: 0.5 } };
  await tabs([{ localStorage, backend: { start: async () => ({ kind: 'job', id: 'b-1-a' }), ...jobs(table) } }], async (page) => {
    await page.enqueueOne('https://cdn.example/a.mp4');
    localStorage.setItem('siphon:queue', '[]');
    table['b-1-a'] = { state: 'done', stage: 'ready', filename: 'a.mp4' };
    await until('the row is saved as done', () => localStorage.json('siphon:queue')[0]?.state === 'done');
  });
});

/** Your server, taking no job until `room` is set. */
function busyServer() {
  const server = { room: false, made: [] };
  server.backend = {
    full: true,
    start: async (url) => {
      if (!server.room) throw Object.assign(new Error('Too many downloads at once.'), { busy: true });
      server.made.push(url);
      return { kind: 'job', id: `s${server.made.length}` };
    },
    poll: async () => ({ state: 'running', stage: 'downloading' }),
  };
  return server;
}

test('a row waiting for room on your server is asked for by one tab, not by each', async () => {
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [] });
  const server = busyServer();
  const pages = [];
  try {
    pages.push(await openPage({ localStorage, backend: server.backend }));
    await pages[0].enqueueOne('https://video.example/1');
    pages.push(await openPage({ localStorage, backend: server.backend }));
    await idle();
    server.room = true;
    await until('both tabs follow the job', () => pages.every((page) => page.rows()[0]?.id === 's1' && page.rows()[0].state === 'running'));
    await idle();
    assert.deepEqual(server.made, ['https://video.example/1']);
  } finally {
    for (const page of pages) page.leave();
  }
});

test('and two tabs brought back together still ask once', async () => {
  const localStorage = storage({
    'siphon:settings': settings({ helper: SERVER }),
    'siphon:queue': [row(1, { state: 'starting', stage: 'waiting', filename: undefined })],
  });
  const server = busyServer();
  server.room = true;
  const pages = await Promise.all([1, 2].map(() => openPage({ localStorage, backend: server.backend })));
  try {
    await until('both tabs follow the job', () => pages.every((page) => page.rows()[0]?.id === 's1'));
    assert.equal(server.made.length, 1);
  } finally {
    for (const page of pages) page.leave();
  }
});

test('a waiting row goes to the next tab at once when its own is closed', async () => {
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [] });
  const server = busyServer();
  const first = await openPage({ localStorage, backend: server.backend });
  await first.enqueueOne('https://video.example/1');
  first.leave();
  server.room = true;
  await tabs([{ localStorage, backend: server.backend }], async (page) => {
    await until('the job is made', () => page.rows()[0]?.id === 's1');
  });
});

test('a list that came without some of its videos still says so after a reload', async () => {
  const note = '2 of 12 videos could not be downloaded.';
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [row(1, { id: 's1', playlist: true })] });
  await tabs([{ localStorage, backend: jobs({ s1: { state: 'done', stage: 'ready', filename: 'List.zip', note } }) }], async (page) => {
    assert.match(page.rowHtml(page.rows()[0]), /2 of 12 videos could not be downloaded/);
  });
});

test('a finished file whose link did not outlive a reload offers Try again', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [row(2), row(1, { id: 's1' })] });
  await tabs([{ localStorage, backend: jobs({ s1: { state: 'done' } }) }], async (page) => {
    const [streamed, kept] = page.rows().map((entry) => page.rowHtml(entry));
    assert.match(streamed, /data-retry="2-abc-0"/);
    assert.match(kept, />Save</);
    assert.doesNotMatch(kept, /data-retry/, 'a file that is still there needs no second download');
  });
});

test('the title says how a download ended, not that it is done when it failed', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [] });
  const table = { 'b-1-a': { state: 'running', stage: 'downloading' } };
  await tabs([{ localStorage, backend: { start: async () => ({ kind: 'job', id: 'b-1-a' }), ...jobs(table) } }], async (page) => {
    page.document.hidden = true;
    await page.enqueueOne('https://cdn.example/a.mp4');
    table['b-1-a'] = { state: 'error', error: 'The host answered 403.' };
    await until('the row failed', () => page.rows()[0].state === 'error');
    await idle();
    assert.equal(page.document.title, 'Failed · siphon');
  });
});

test('and counts as running only what runs', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [] });
  let made = 0;
  const backend = {
    start: async () => ({ kind: 'job', id: `b-1-${(made += 1)}` }),
    poll: async (id) => ({ state: 'running', stage: Number(id.slice(4)) > 4 ? 'queued' : 'downloading' }),
  };
  await tabs([{ localStorage, backend }], async (page) => {
    for (let i = 0; i < 7; i += 1) await page.enqueueOne(`https://cdn.example/${i}.mp4`);
    await until('all have been polled', () => page.rows().every((entry) => entry.stage !== 'starting'));
    await idle();
    assert.equal(page.document.title, '4 running · siphon');
  });
});

test('a download keeps the options it was queued with, whatever is saved while it waits', async () => {
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [] });
  const server = busyServer();
  const asked = [];
  const backend = {
    ...server.backend,
    start: async (url, preset, options) => {
      const job = await server.backend.start(url);
      asked.push([preset, options.playlist, options.ytdlp.clipStart]);
      return job;
    },
  };
  await tabs([{ localStorage, backend }], async (page) => {
    const waiting = page.enqueueMany(['https://video.example/1', 'https://video.example/2']);
    const saved = { ...localStorage.json('siphon:settings'), preset: 'audio_best', ytdlp: { clipStart: '50' } };
    localStorage.setItem('siphon:settings', JSON.stringify(saved));
    page.hear('siphon:settings');
    await waiting;
    await idle();
    server.room = true;
    await until('both are started', () => asked.length === 2);
    assert.deepEqual(asked, [['video_best', false, ''], ['video_best', false, '']]);
  });
});

test('a tab opened while a link is identified does not write over how it ended', async () => {
  const localStorage = storage({ 'siphon:settings': settings(), 'siphon:queue': [] });
  let identified;
  const slow = new Promise((resolve) => {
    identified = resolve;
  });
  const table = { 'b-1-a': { state: 'done', stage: 'ready', filename: 'slow.mp4' }, 'b-2-b': { state: 'running', stage: 'downloading' } };
  const one = await openPage({ localStorage, backend: { start: () => slow, ...jobs(table) } });
  let two;
  try {
    const starting = one.enqueueOne('https://cdn.example/slow.mp4');
    one.saveQueue();
    two = await openPage({ localStorage, backend: { start: async () => ({ kind: 'job', id: 'b-2-b' }), ...jobs(table) } });
    await idle();
    identified({ kind: 'job', id: 'b-1-a' });
    await starting;
    const saved = () => localStorage.json('siphon:queue').find((item) => item.url.endsWith('/slow.mp4'));
    await until('it is saved as done', () => saved().state === 'done');
    await two.enqueueOne('https://cdn.example/other.mp4');
    assert.equal(saved().state, 'done');
    assert.equal(saved().id, 'b-1-a');
  } finally {
    one.leave();
    two?.leave();
  }
});

test('two tabs that follow one download save its file once', async () => {
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [row(1, { id: 's1', state: 'running', filename: undefined })] });
  const table = { s1: { state: 'running', stage: 'downloading' } };
  const backend = jobs(table);
  await tabs([{ localStorage, backend }, { localStorage, backend }], async (one, two) => {
    let saved = 0;
    for (const { document } of [one, two]) {
      const make = document.createElement;
      document.createElement = () => Object.assign(make(), { click: () => (saved += 1) });
    }
    table.s1 = { state: 'done', stage: 'ready', filename: 'Film.mp4' };
    await until('both tabs show it done', () => [one, two].every((page) => page.rows()[0].state === 'done'));
    await idle();
    assert.equal(saved, 1);
  });
});

test('nor what your server has put in line behind the others', async () => {
  const localStorage = storage({ 'siphon:settings': settings({ helper: SERVER }), 'siphon:queue': [] });
  let made = 0;
  const backend = {
    full: true,
    start: async () => ({ kind: 'job', id: `s${(made += 1)}` }),
    // As server/app.py reports a job no thread has taken yet.
    poll: async (id) => (id === 's4' ? { state: 'queued', stage: 'starting' } : { state: 'running', stage: 'downloading' }),
  };
  await tabs([{ localStorage, backend }], async (page) => {
    for (let i = 0; i < 4; i += 1) await page.enqueueOne(`https://video.example/${i}`);
    await until('the others have been polled', () => page.rows().filter((entry) => entry.stage === 'downloading').length === 3);
    await idle();
    assert.equal(page.document.title, '3 running · siphon');
  });
});

test('a sheet already open follows the server another tab set, and keeps what was typed in it', async () => {
  const localStorage = storage({ 'siphon:settings': settings() });
  const secrets = { key: '' };
  const detectEndpoint = async (address) => (address ? SERVER : HERE);
  await tabs([{ localStorage, secrets, detectEndpoint }, { localStorage, secrets, detectEndpoint }], async (one, two) => {
    two.document.getElementById('openSettings').dispatchEvent({ type: 'click' });
    two.document.getElementById('optClipEnd').value = '1:30';
    one.saveSheet({ endpoint: 'https://own.example', endpointKey: 'a-key', optClipStart: '0:10' });
    await until('the server is saved with its key', () => localStorage.json('siphon:settings').keyed);
    two.hear('siphon:settings');
    await idle();
    two.document.getElementById('optRate').value = '5M';
    two.document.getElementById('saveSettings').dispatchEvent({ type: 'click' });
    await until('the option is saved', () => localStorage.json('siphon:settings').ytdlp?.rateLimit === '5M');
    const kept = localStorage.json('siphon:settings');
    assert.equal(kept.endpoint, 'https://own.example');
    assert.equal(secrets.key, 'a-key');
    assert.deepEqual([kept.ytdlp.clipStart, kept.ytdlp.clipEnd], ['0:10', '1:30']);
  });
});
