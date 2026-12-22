/*
 * Copyright 2026 Julien Bombled
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Seeded random pictures, judged by the real size of each file rather than by what the scanner sees.
// The markup tells the truth and no file is smaller than 16 px, so that rounding stays marginal.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const CASES = 4000;
/** Share of the minimum under which a file is clearly too small, past any rounding of the natural size. */
const CLEARLY_BELOW = 0.9;
const CDN = 'https://cdn.example.com';

const prevWindow = globalThis.window;
const prevDocument = globalThis.document;
let current = null;
globalThis.window = { location: { href: 'https://example.com/g' } };
globalThis.document = {
  title: 't',
  querySelectorAll: (selector) => (selector === 'img' ? [current] : []),
  createElement: () => ({})
};
after(() => {
  globalThis.window = prevWindow;
  globalThis.document = prevDocument;
});

const { deduplicateMedia, pruneDomCoveredImages } = await import('../src/shared/media_classifier.js');
await import('../src/content/dom_scanner.js');

let seed = 1;
// Park-Miller generator: the same seed always builds the same page.
const random = () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};
const pick = (values) => values[Math.floor(random() * values.length)];
const chance = (share) => random() < share;

const element = (attrs, extra = {}) => ({
  ...extra,
  getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
  querySelectorAll: () => []
});

/** One <img>, maybe in a <picture>, with the files behind it and what the browser shows of it. */
function buildCase(minimum) {
  const files = new Map();
  const sizeAround = () => pick([16, 24, 32, 45, 50, 64, 100, 220, 300, 440, 500, 640, 900, 1600, 3000]);
  const aspect = pick([0.75, 1, 1.5]);
  const base = pick([16, 23, 32, 50, 110, 220, 400, 800]);
  const file = (crop, width, ratio = aspect) => {
    const url = `${CDN}/f${files.size}.jpg`;
    files.set(url, { crop, width, height: Math.round(width * ratio) });
    return url;
  };
  const list = (crop, ratio, kind) => {
    if (kind === 'bare') {
      return [{ url: file(crop, sizeAround(), ratio), density: 1, text: '' }];
    }
    if (kind === 'w') {
      return [...new Set([sizeAround(), sizeAround(), sizeAround()])]
        .map((width) => ({ url: file(crop, width, ratio), width, text: ` ${width}w` }));
    }
    const densities = [1, 1.5, 2, 3].filter(() => chance(0.45));
    const used = densities.length ? densities : [2];
    // Beside other densities, the 1x candidate is usually written without descriptor.
    const bareOne = used.length > 1 && chance(0.6);
    return used.map((density) => ({
      url: file(crop, Math.round(base * density), ratio),
      density,
      text: density === 1 && bareOne ? '' : ` ${density}x`
    }));
  };
  const textOf = (candidates) => candidates.map((entry) => entry.url + entry.text).join(', ');
  const kinds = ['w', 'x', 'bare'];
  const attrs = {};
  const media = [];
  let imgList = null;
  let sources = [];
  let src = '';
  const formats = chance(0.2);
  if (formats) {
    // The same picture in two or three formats, the last one being the <img> itself.
    const kind = pick(kinds);
    const widths = [...new Set([sizeAround(), sizeAround()])];
    const densities = pick([[1], [1, 2], [2], [1, 1.5, 3]]);
    const sameList = () => {
      if (kind === 'bare') {
        return [{ url: file('main', base), density: 1, text: '' }];
      }
      if (kind === 'w') {
        return widths.map((width) => ({ url: file('main', width), width, text: ` ${width}w` }));
      }
      return densities.map((density) => ({
        url: file('main', Math.round(base * density)),
        density,
        text: density === 1 && densities.length > 1 ? '' : ` ${density}x`
      }));
    };
    sources = chance(0.5) ? [sameList(), sameList()] : [sameList()];
    src = file('main', kind === 'w' ? widths[0] : base);
    if (kind !== 'bare') {
      imgList = sameList();
    }
    if (chance(0.5)) {
      // A dark mode variant of the same picture.
      media.push([{ url: file('dark', base), density: 1, text: '' }]);
    }
  } else if (chance(0.25)) {
    src = pick(['data:image/gif;base64,R0lGODlhAQABAAAAACw=', '']);
    if (chance(0.6)) {
      attrs['data-src'] = file('main', sizeAround());
    }
    if (!attrs['data-src'] || chance(0.4)) {
      attrs['data-srcset'] = textOf(list('main', aspect, 'w'));
    }
    const lazyFile = files.get(attrs['data-src']);
    if (lazyFile && chance(0.5)) {
      attrs.width = String(lazyFile.width);
      attrs.height = String(lazyFile.height);
    }
  } else {
    if (chance(0.85)) {
      src = file('main', sizeAround());
    }
    if (chance(0.6)) {
      imgList = list('main', aspect, pick(kinds));
    }
    if (chance(0.3)) {
      sources = [list('main', aspect, pick(kinds))];
    }
    if (chance(0.25)) {
      media.push(list('art', pick([0.5, 1, 1.5]), pick(kinds)));
    }
    if (!src && !imgList && sources.length === 0) {
      src = file('main', sizeAround());
    }
    if (chance(0.08)) {
      const at = (density, text) => ({ url: file('main', Math.round(base * density)), density, text });
      src = file('main', base);
      imgList = [at(2, ' 2x')];
      sources = [[at(1, ''), at(2, ' 2x')]];
    }
  }
  // A candidate without descriptor is the 1x file of the picture, and so is src unless widths are listed.
  const lists = [imgList, ...sources].filter(Boolean);
  const hasWidths = lists.some((entries) => entries.some((entry) => entry.width));
  const hasOneX = lists.some((entries) => entries.some((entry) => !entry.text || entry.text.endsWith('x')));
  if (hasOneX) {
    const bare = lists.filter((entries) => entries.length === 1 && !entries[0].text).map((entries) => entries[0].url);
    // Beside an x list of the <img> itself, src is its 1x file whatever the sources declare.
    const srcIsOneX = imgList ? !imgList.some((entry) => entry.width) : !hasWidths;
    for (const url of srcIsOneX ? [src, ...bare] : bare) {
      if (files.has(url)) {
        files.set(url, { crop: 'main', width: base, height: Math.round(base * aspect) });
      }
    }
  }
  if (src) {
    attrs.src = src;
  }
  if (imgList) {
    attrs.srcset = textOf(imgList);
  }

  const artShown = media.length > 0 && chance(0.4) ? media[0] : null;
  const source = sources.length > 0 && (formats || chance(0.75)) ? pick(sources) : null;
  const shownList = artShown || source || imgList;
  let chosen = { url: src, density: 1 };
  if (shownList) {
    const options = [...shownList];
    if (src && shownList === imgList && !shownList.some((entry) => entry.width || entry.density === 1)) {
      options.push({ url: src, density: 1 });
    }
    chosen = pick(options);
  }
  const loaded = Boolean(chosen.url) && (chosen.url.startsWith('data:') || chance(0.85));
  const real = files.get(chosen.url);
  let naturalWidth = loaded && !real ? 1 : 0;
  let naturalHeight = naturalWidth;
  if (loaded && real) {
    const density = chosen.width ? chosen.width / Math.max(50, pick([100, 300, chosen.width, 1200])) : chosen.density;
    naturalWidth = Math.round(real.width / density);
    naturalHeight = Math.round(real.height / density);
  }

  const elements = [
    ...media.map((entries) => element({ media: '(min-width: 600px)', srcset: textOf(entries) })),
    ...sources.map((entries) => element({ srcset: textOf(entries) }))
  ];
  const pictureElement = {
    querySelectorAll: (selector) => elements.filter((entry) => entry.getAttribute(selector.slice(7, -1)) !== null)
  };
  const width = Number(attrs.width || 0) || naturalWidth || (chance(0.3) ? pick([16, 50, 400]) : 0);
  const img = element(attrs, {
    currentSrc: loaded ? chosen.url : '',
    naturalWidth,
    naturalHeight,
    width,
    height: Number(attrs.height || 0) || naturalHeight || width,
    complete: loaded,
    closest: (selector) => (selector === 'picture' && elements.length > 0 ? pictureElement : null)
  });
  const onScreen = loaded ? chosen.url : '';
  const network = [...files.keys()].filter((url) => url === onScreen || chance(0.3));
  return {
    img,
    files,
    network,
    onScreen,
    minimum,
    formats,
    markup: { ...attrs, sources: sources.map(textOf), media: media.map(textOf), onScreen, naturalWidth, loaded }
  };
}

function scanAndMerge({ img, network, minimum }) {
  current = img;
  const scan = globalThis.window.__mediaHarvestScan({
    minImageDimensionPx: minimum,
    previewMaxWidthPx: 240,
    previewFrameQuality: 0.7,
    mediaTypes: { VIDEO: 'video', IMAGE: 'image', AUDIO: 'audio' },
    sourceTag: 'dom',
    directExtensions: ['jpg']
  });
  const captured = network.map((url) => ({ url, type: 'image', source: 'network', ext: 'jpg' }));
  const listed = pruneDomCoveredImages(
    deduplicateMedia([...captured, ...scan.items]),
    scan.items,
    scan.rejectedImageUrls
  );
  return { cards: scan.items, listed: listed.map((item) => item.url) };
}

/** Runs every seeded page and returns the first few that break the given rule. */
function offenders(rule) {
  const found = [];
  for (let index = 1; index <= CASES && found.length < 3; index += 1) {
    seed = index * 7919 + 17;
    const page = buildCase(pick([0, 64, 300, 500]));
    const broken = rule(page, scanAndMerge(page));
    if (broken) {
      found.push({ seed: index, url: broken, minimum: page.minimum, ...page.markup });
    }
  }
  return found;
}

const reaches = (file, minimum) => file.width >= minimum && file.height >= minimum;

test('dom_scanner and the merge never lose a picture whose file reaches the minimum', () => {
  assert.deepEqual(offenders(({ files, network, onScreen, minimum }, { listed }) => (
    [...network, onScreen].find((url) => {
      const file = files.get(url);
      return file && reaches(file, minimum) && !listed.some((other) => {
        const kept = files.get(other);
        return kept && kept.crop === file.crop && kept.width >= file.width;
      });
    })
  )), []);
});

test('dom_scanner gives no sized card to a file clearly below the minimum', () => {
  // A picture that has not loaded is only known by its layout box, which is left out of this rule.
  assert.deepEqual(offenders(({ files, onScreen, minimum }, { cards }) => onScreen && cards.find((card) => {
    const file = files.get(card.url);
    return file && card.width > 0 && card.height > 0 && !reaches(file, minimum * CLEARLY_BELOW);
  })?.url || ''), []);
});

test('dom_scanner gives one card to a picture offered in several formats', () => {
  // A picture that has not loaded has nothing on screen to tell its src from the other formats.
  assert.deepEqual(offenders(({ files, formats, onScreen }, { cards }) => (
    formats && onScreen && cards.filter((card) => files.get(card.url)?.crop === 'main')[1]?.url
  )), []);
});

const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
const PRODUCT = {
  formats: [1, 2, 3],
  source: ['srcset', 'data-srcset', 'both'],
  key: ['src', 'data-src', 'data-srcset', 'data-lazy-src', 'data-original'],
  holder: [true, false],
  state: ['unloaded', 'kept', 'removed'],
  side: [24, 640],
  sized: [true, false]
};
const combinations = () => Object.entries(PRODUCT).reduce(
  (rows, [name, values]) => rows.flatMap((row) => values.map((value) => ({ ...row, [name]: value }))),
  [{}]
);

/** A picture behind a lazy loader: before it runs, after it, and after it removed its data-* attributes. */
function lazyCase({ formats, source, key, holder, state, side, sized }) {
  const url = (ext) => `${CDN}/p.${ext}`;
  const loaded = state !== 'unloaded';
  const sources = ['avif', 'webp'].slice(2 - (formats - 1)).map((ext) => {
    const attrs = { type: `image/${ext}` };
    if (loaded || source !== 'data-srcset') {
      attrs.srcset = !loaded && source === 'both' ? GIF : url(ext);
    }
    if (source !== 'srcset' && state !== 'removed') {
      attrs['data-srcset'] = url(ext);
    }
    return attrs;
  });
  const attrs = {};
  if (key === 'src' || loaded) {
    attrs.src = url('jpg');
  } else if (holder) {
    attrs.src = GIF;
  }
  if (loaded && key === 'data-srcset') {
    attrs.srcset = url('jpg');
  }
  if (key !== 'src' && state !== 'removed') {
    attrs[key] = url('jpg');
  }
  if (sized) {
    attrs.width = String(side);
    attrs.height = String(side);
  }
  const live = sources.find((entry) => entry.srcset && entry.srcset !== GIF);
  const holderShown = !loaded && attrs.src === GIF && !sources.some((entry) => entry.srcset);
  let currentSrc = holderShown ? GIF : '';
  let natural = holderShown ? 1 : 0;
  if (loaded) {
    currentSrc = live ? live.srcset : url('jpg');
    natural = side;
  }
  const elements = sources.map((entry) => element(entry));
  const box = sized ? side : natural;
  return element(attrs, {
    currentSrc,
    naturalWidth: natural,
    naturalHeight: natural,
    width: box,
    height: box,
    complete: loaded || holderShown,
    closest: (selector) => (selector === 'picture' && elements.length > 0 ? { querySelectorAll: () => elements } : null)
  });
}

test('dom_scanner lists a lazy loaded picture once, whatever the loader has done so far', () => {
  const wrong = combinations().filter((shape) => {
    current = lazyCase(shape);
    const count = globalThis.window.__mediaHarvestScan({
      minImageDimensionPx: 64, mediaTypes: { IMAGE: 'image' }, sourceTag: 'dom', directExtensions: ['jpg']
    }).items.filter((item) => !item.url.startsWith('data:')).length;
    const { formats, source, key, state, side, sized } = shape;
    if (side < 64) {
      // An icon that has not loaded and states no size cannot be told from a photo.
      return (sized || state !== 'unloaded') && count > 0;
    }
    // A lazy source beside a real src not yet loaded may be a low quality stand-in: both stay.
    const standIn = formats > 1 && source !== 'srcset' && key === 'src' && state === 'unloaded';
    return count !== (standIn ? 2 : 1);
  });
  assert.deepEqual(wrong.slice(0, 3), []);
});
