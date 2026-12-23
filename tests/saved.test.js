/**
 * What the page makes of its own storage when the storage is not as it left it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { cleanRows, cleanSettings, mergeRows } from '../web/saved.js';

const DEFAULTS = {
  endpoint: '', key: '', helper: { kind: 'none', label: 'this device only' }, coreUrl: '',
  ytdlp: { sponsorblock: false }, preset: 'video_best', subs: 'off', subLangs: 'en',
};
const PRESETS = ['video_best', 'audio_mp3'];
const clean = (saved) => cleanSettings(saved, DEFAULTS, PRESETS);

test('settings that are not settings are the defaults', () => {
  for (const saved of [null, undefined, 7, 'x', [], [1]]) assert.deepEqual(clean(saved), DEFAULTS);
});

test('one damaged field costs that field, not the others', () => {
  const kept = clean({ helper: null, preset: 'audio_mp3', subs: 'embed', subLangs: 'fr' });
  assert.deepEqual(kept.helper, DEFAULTS.helper);
  assert.deepEqual([kept.preset, kept.subs, kept.subLangs], ['audio_mp3', 'embed', 'fr']);
  const rest = clean({ endpoint: { a: 1 }, key: 5, ytdlp: 'x', preset: 'video_8k', subs: 1, helper: { kind: 'something-else' } });
  assert.deepEqual(rest, DEFAULTS);
});

test('good settings come back as they were, a field this version does not know included', () => {
  const saved = { ...DEFAULTS, endpoint: 'https://own.example', helper: { kind: 'siphon', label: 'yt-dlp', ffmpeg: true }, siteInstance: 'https://inv.example' };
  assert.deepEqual(clean(saved), saved);
});

const row = (at, extra = {}) => ({ key: `${at}-abc-0`, url: 'https://cdn.example/a.mp4', state: 'done', ...extra });

test('a saved list keeps its rows and drops what is not one', () => {
  assert.deepEqual(cleanRows({ length: 3 }), []);
  assert.deepEqual(cleanRows([null, 3, 'x', [], {}, row(1), row(1), { ...row(2), url: null }, { ...row(3), state: 'odd' }]), [row(1)]);
});

test('two tabs: the rows the other one saved are still there after this one saves', () => {
  const mine = [row(30), row(10)];
  const stored = [row(40), row(20), row(10, { state: 'expired' })];
  const saved = mergeRows(mine, stored, new Set([row(30).key, row(10).key]));
  assert.deepEqual(saved.map((entry) => entry.key), [row(40), row(30), row(20), row(10)].map((entry) => entry.key));
  assert.equal(saved.at(-1).state, 'done', 'a row this tab holds is as this tab has it');
});

test('and a row this tab removed does not come back from storage', () => {
  assert.deepEqual(mergeRows([], [row(10)], new Set([row(10).key])), []);
});
