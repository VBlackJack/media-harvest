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

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Guard: the popup and options stylesheets keep every colour in :root custom properties.

// Minimum non-root rule count per file: proves the scan reached the whole stylesheet.
const FILES = new Map([
  ['src/popup/popup.css', 100],
  ['src/options/options.css', 30],
]);

const NAMED_COLOURS = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
  blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid
  darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink
  deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold
  goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush
  lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
  lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
  mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise
  palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
  saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
  springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(/\s+/));

const COLOUR_FUNCTION = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i;
const HEX_COLOUR = /#[0-9a-f]{3,8}\b/i;

// Comments removed, url(...) content and quoted strings made opaque.
function sanitize(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\([^)]*\)/gi, 'url()')
    .replace(/"[^"]*"|'[^']*'/g, '""');
}

// Leaf rules ({ selector, body }) of a stylesheet, descending into at-rules.
function leafRules(css) {
  const rules = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open === -1) break;
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const prelude = css.slice(i, open).trim();
    const body = css.slice(open + 1, j - 1);
    if (body.includes('{')) rules.push(...leafRules(body));
    else rules.push({ selector: prelude, body });
    i = j;
  }
  return rules;
}

const isRoot = (rule) => rule.selector.split(',').map((s) => s.trim()).join() === ':root';

function declarations(body) {
  return body
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d.includes(':'))
    .map((d) => {
      const k = d.indexOf(':');
      return { prop: d.slice(0, k).trim(), value: d.slice(k + 1).trim() };
    });
}

function findColourLiterals(value) {
  const found = [];
  if (HEX_COLOUR.test(value)) found.push('hex');
  if (COLOUR_FUNCTION.test(value)) found.push('colour function');
  const idents = value.replace(/var\(\s*--[\w-]+/gi, '').match(/[a-z][a-z-]*/gi) ?? [];
  for (const id of idents) if (NAMED_COLOURS.has(id.toLowerCase())) found.push(`named colour ${id}`);
  return found;
}

function analyse(file) {
  const css = sanitize(readFileSync(file, 'utf8'));
  const rules = leafRules(css);
  return {
    css,
    rootRules: rules.filter(isRoot),
    otherRules: rules.filter((r) => !isRoot(r)),
  };
}

function rootVariables(rootRules) {
  const vars = {};
  for (const rule of rootRules) {
    for (const { prop, value } of declarations(rule.body)) if (prop.startsWith('--')) vars[prop] = value;
  }
  return vars;
}

// WCAG 2.x contrast helpers. Colours are [r, g, b, a].
function parseColour(value) {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((k) => parseInt(hex[1].slice(k, k + 2), 16)).concat(1);
  const fn = value.match(/^rgba?\(([^)]*)\)$/i);
  assert.ok(fn, `unsupported colour value: ${value}`);
  const [r, g, b, a = 1] = fn[1].split(',').map(Number);
  return [r, g, b, a];
}

const flatten = ([r, g, b, a], backdrop) =>
  [r, g, b].map((v, i) => v * a + backdrop[i] * (1 - a));

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Contrast of a foreground token over a (possibly translucent) background token drawn on a page colour.
function pairRatio(vars, fg, bgToken, page) {
  const pageRgb = parseColour(vars[page]).slice(0, 3);
  const back = flatten(parseColour(vars[bgToken]), pageRgb);
  return contrast(flatten(parseColour(vars[fg]), back), back);
}

for (const [file, minRules] of FILES) {
  const { css, rootRules, otherRules } = analyse(file);
  const vars = rootVariables(rootRules);

  test(`${file}: guard reaches the stylesheet`, () => {
    assert.ok(rootRules.length > 0, 'no :root rule found');
    assert.ok(Object.keys(vars).length >= 14, 'fewer :root custom properties than expected');
    assert.ok(otherRules.length >= minRules, `only ${otherRules.length} non-root rules`);
  });

  test(`${file}: no colour literal outside :root`, () => {
    const offenders = [];
    for (const rule of otherRules) {
      for (const { prop, value } of declarations(rule.body)) {
        const found = findColourLiterals(value);
        if (found.length) offenders.push(`${rule.selector} { ${prop}: ${value} } -> ${found.join(', ')}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  test(`${file}: every var(--x) is defined in :root`, () => {
    const used = new Set([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]));
    assert.ok(used.size > 0, 'no var() usage found');
    const missing = [...used].filter((name) => !(name in vars));
    assert.deepEqual(missing, []);
  });

  test(`${file}: custom properties are declared only in :root`, () => {
    const stray = [];
    for (const rule of otherRules) {
      for (const { prop } of declarations(rule.body)) if (prop.startsWith('--')) stray.push(`${rule.selector} { ${prop} }`);
    }
    assert.deepEqual(stray, []);
  });

  test(`${file}: base text and control outlines meet WCAG contrast`, (t) => {
    for (const page of ['--bg', '--surface']) {
      const border = contrast(parseColour(vars['--border-control']).slice(0, 3), parseColour(vars[page]).slice(0, 3));
      assert.ok(border >= 3, `--border-control on ${page}: ${border.toFixed(2)}`);
      for (const fg of ['--text', '--muted']) {
        const ratio = contrast(parseColour(vars[fg]).slice(0, 3), parseColour(vars[page]).slice(0, 3));
        assert.ok(ratio >= 4.5, `${fg} on ${page}: ${ratio.toFixed(2)}`);
        t.diagnostic(`${fg} on ${page}: ${ratio.toFixed(2)}`);
      }
      t.diagnostic(`--border-control on ${page}: ${border.toFixed(2)}`);
    }
  });
}

test('src/popup/popup.css: text tokens meet 4.5:1 on their backgrounds', (t) => {
  const vars = rootVariables(analyse('src/popup/popup.css').rootRules);
  // [foreground, background token (null: the page colour itself), page colours it can sit on]
  const pairs = [
    ['--info-text', '--info-bg', ['--bg', '--surface']],
    ['--danger-text-soft', '--danger-bg', ['--bg', '--surface']],
    ['--danger-text', '--danger-bg', ['--bg', '--surface']],
    ['--warning', '--warning-bg', ['--bg', '--surface']],
    ['--success', null, ['--bg']],
    ['--on-accent', '--accent-strong', ['--bg']],
  ];
  for (const [fg, bgToken, pages] of pairs) {
    for (const page of pages) {
      const ratio = bgToken
        ? pairRatio(vars, fg, bgToken, page)
        : contrast(parseColour(vars[fg]).slice(0, 3), parseColour(vars[page]).slice(0, 3));
      const label = `${fg} on ${bgToken ? `${bgToken} over ${page}` : page}`;
      t.diagnostic(`${label}: ${ratio.toFixed(2)}`);
      assert.ok(ratio >= 4.5, `${label}: ${ratio.toFixed(2)}`);
    }
  }
});

test('colour detector flags literals outside :root and ignores :root and ID selectors', () => {
  const run = (src) => {
    const rules = leafRules(sanitize(src));
    return rules.filter((r) => !isRoot(r)).flatMap((r) => declarations(r.body).flatMap((d) => findColourLiterals(d.value)));
  };
  assert.deepEqual(run('a { color: #fff; }'), ['hex']);
  assert.deepEqual(run('@media (min-width: 1px) { a { background: rgba(0, 0, 0, 0.5); } }'), ['colour function']);
  assert.deepEqual(run('a { border: 1px solid red; }'), ['named colour red']);
  assert.deepEqual(run('a { color: light-dark(var(--a), var(--b)); }'), ['colour function']);
  assert.deepEqual(run(':root { --a: #fff; --b: rgba(0, 0, 0, 0.5); } #add { margin: 0; }'), []);
  assert.deepEqual(run('#add { color: var(--text); background: transparent; border-color: currentcolor; }'), []);
  assert.deepEqual(run('a { background: url(#abc123) }'), []);
  assert.deepEqual(run('/* #fff */ a { color: inherit; }'), []);
});

test('site_overlay.css and x_overlay.css: host position is never altered, quality wrap never catches pointer events, and focus shadow stays', () => {
  const rules = leafRules(sanitize(readFileSync('src/content/site_overlay.css', 'utf8')));
  const selectorsOf = (rule) => rule.selector.split(',').map((s) => s.trim());
  const bodyOf = (selector) => rules.filter((r) => selectorsOf(r).includes(selector));
  const decl = (rule, prop) => declarations(rule.body).find((d) => d.prop === prop);

  assert.equal(
    rules.some((r) => r.selector.includes('.mh-site-overlay-host') && !r.selector.includes(' ') && decl(r, 'position')),
    false,
    'overlay stylesheet must never set position on any page host class'
  );
  assert.equal(bodyOf('.mh-site-overlay-host-positioned').length, 0);

  const wrapBase = bodyOf('.mh-site-quality-wrap');
  assert.equal(wrapBase.length, 1);
  assert.equal(decl(wrapBase[0], 'pointer-events')?.value, 'none !important');
  assert.equal(decl(wrapBase[0], 'width')?.value, '26px !important');
  assert.equal(decl(wrapBase[0], 'height')?.value, '26px !important');
  assert.equal(decl(wrapBase[0], 'left')?.value, 'auto !important');
  assert.equal(decl(wrapBase[0], 'bottom')?.value, 'auto !important');

  // No rule targeting .mh-site-quality-wrap itself (as the subject of the selector) may ever enable pointer-events.
  const wrapTargetedRules = rules.filter((r) =>
    selectorsOf(r).some((sel) => {
      const subject = sel.trim().split(/\s+/).at(-1) || '';
      return subject.includes('.mh-site-quality-wrap');
    })
  );
  assert.equal(
    wrapTargetedRules.some((r) => {
      const pe = decl(r, 'pointer-events');
      return pe && pe.value.includes('auto');
    }),
    false,
    'quality wrap container must never receive pointer-events: auto'
  );

  const btnBase = bodyOf('.mh-site-download-btn');
  assert.equal(btnBase.length, 1);
  assert.equal(decl(btnBase[0], 'left')?.value, 'auto !important');
  assert.equal(decl(btnBase[0], 'bottom')?.value, 'auto !important');
  assert.equal(decl(btnBase[0], 'transform')?.value, 'none !important');

  const toggleFocus = bodyOf('.mh-site-quality-toggle:focus-visible');
  assert.equal(toggleFocus.length, 1);
  const shadow = decl(toggleFocus[0], 'box-shadow');
  assert.ok(shadow && shadow.value.includes('var(--mh-focus-ring-inner)'), 'focus ring kept');
  assert.ok(/,\s*0\s+2px\s+8px/.test(shadow.value), 'drop shadow kept');

  const xRules = leafRules(sanitize(readFileSync('src/content/x_overlay.css', 'utf8')));
  const xBodyOf = (selector) => xRules.filter((r) => selectorsOf(r).includes(selector));
  assert.equal(decl(xBodyOf('.mh-x-download-btn')[0], 'flex')?.value, '0 0 auto');
  assert.equal(decl(xBodyOf('.mh-x-quality-wrap')[0], 'flex')?.value, '0 0 auto');
  assert.equal(xBodyOf(':fullscreen .mh-x-quality-wrap').length, 1);
});
