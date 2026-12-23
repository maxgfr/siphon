/**
 * What comes back from localStorage, before anything trusts its shape.
 *
 * Every project site of a github.io account shares one localStorage, an earlier version
 * wrote other shapes, and a write can be cut short. One null where an object
 * belongs stopped the page half-way through its start, on this visit and on
 * every one after it. With one in the list, no download could be started.
 *
 * Pure: values in, values out, so it is tested without a browser.
 */

const HELPERS = new Set(['none', 'siphon', 'cobalt', 'piped', 'invidious', 'relay']);
const SUBS = new Set(['off', 'embed', 'files']);
const STATES = new Set(['starting', 'running', 'done', 'error', 'expired']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The saved settings over the defaults, each one kept only if it is of the
 * kind the page works with. The rest is dropped, one field at a time: a
 * damaged helper does not cost the person their quality.
 *
 * @param {unknown} saved
 * @param {object} defaults
 * @param {string[]} presets  the ids of the qualities offered
 */
export function cleanSettings(saved, defaults, presets) {
  const from = isObject(saved) ? saved : {};
  const out = { ...defaults, ...from };
  for (const name of ['endpoint', 'key', 'coreUrl', 'subLangs']) {
    if (typeof out[name] !== 'string') out[name] = defaults[name];
  }
  if (!isObject(out.helper) || !HELPERS.has(out.helper.kind)) out.helper = defaults.helper;
  if (!isObject(out.ytdlp)) out.ytdlp = defaults.ytdlp;
  if (!presets.includes(out.preset)) out.preset = defaults.preset;
  if (!SUBS.has(out.subs)) out.subs = defaults.subs;
  return out;
}

/** The rows of a saved list that are rows: an address, a key of their own, a state the page knows. */
export function cleanRows(saved) {
  const seen = new Set();
  return (Array.isArray(saved) ? saved : []).filter((row) => {
    if (!isObject(row) || typeof row.key !== 'string' || !row.key || seen.has(row.key)) return false;
    if (typeof row.url !== 'string' || !STATES.has(row.state)) return false;
    seen.add(row.key);
    return true;
  });
}

/** When a row was added, which its key starts with. */
const addedAt = (row) => Number.parseInt(row.key, 10) || 0;

/**
 * The list to save: this tab's rows, and the ones another tab saved.
 *
 * Each tab used to write its own list over the other's. With two open, the
 * last to save won, and a download your server was still making lost the only
 * way back to it. A row this tab holds, or held and let go of, is this tab's
 * to decide; any other is left as it was found.
 *
 * @param {object[]} mine
 * @param {unknown} stored  what is in storage now
 * @param {Set<string>} held  the key of every row this tab has had
 */
export function mergeRows(mine, stored, held) {
  const others = cleanRows(stored).filter((row) => !held.has(row.key));
  if (others.length === 0) return mine;
  // Newest first, as the list is shown; rows added in the same millisecond keep their order.
  return [...mine, ...others].sort((a, b) => addedAt(b) - addedAt(a));
}
