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
