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
import {
  addTemporaryRefererRule,
  resolveExtensionInitiatorHost,
  attachDownloadDnrRule,
  attachSaverTabDnrRule,
  detachDownloadDnrRule,
  detachSaverTabDnrRule,
  pruneOrphanedSessionDnrRules,
  removeTemporaryRefererRule,
  withTemporaryRefererRule
} from '../src/background/dnr_manager.js';

test('addTemporaryRefererRule rejects invalid schemes and handles missing chrome.declarativeNetRequest', async () => {
  const originalChrome = globalThis.chrome;
  try {
    delete globalThis.chrome;
    const noChrome = await addTemporaryRefererRule('https://example.com/v.mp4', 'https://example.com/watch');
    assert.equal(noChrome, null);

    globalThis.chrome = {
      declarativeNetRequest: {
        updateSessionRules: async () => {}
      }
    };
    const invalidTarget = await addTemporaryRefererRule('blob:https://example.com/abc', 'https://example.com/watch');
    assert.equal(invalidTarget, null);

    const invalidReferer = await addTemporaryRefererRule('https://example.com/v.mp4', 'javascript:alert(1)');
    assert.equal(invalidReferer, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule, attach/detach, and withTemporaryRefererRule manage session rules cleanly', async () => {
  const originalChrome = globalThis.chrome;
  const addedRules = [];
  const removedRuleIds = [];

  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    declarativeNetRequest: {
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        addedRules.push(...addRules);
        removedRuleIds.push(...removeRuleIds);
      }
    }
  };

  try {
    const ruleId = await addTemporaryRefererRule(
      'https://cdn.example.com/video.mp4',
      'https://example.com/watch?v=1',
      { extensionInitiatorOnly: true }
    );
    assert.ok(typeof ruleId === 'number');
    assert.equal(addedRules.length, 1);
    assert.equal(addedRules[0].id, ruleId);
    assert.deepEqual(addedRules[0].condition.initiatorDomains, ['test_extension_id']);

    await attachDownloadDnrRule(1234, ruleId);
    await detachDownloadDnrRule(1234);
    assert.ok(removedRuleIds.includes(ruleId));

    // withTemporaryRefererRule executes task and removes rule
    let executed = false;
    await withTemporaryRefererRule(
      'https://cdn.example.com/part.mp4',
      'https://example.com/watch?v=2',
      async () => {
        executed = true;
      }
    );
    assert.equal(executed, true);
    assert.equal(addedRules.length, 2);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('dnr_manager persists saver tab rules and prunes orphaned session rules', async () => {
  const originalChrome = globalThis.chrome;
  const sessionStore = new Map();
  let activeSessionRules = [{ id: 9055, priority: 1 }, { id: 9056, priority: 1 }];

  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    storage: {
      session: {
        get: async (key) => {
          if (key === null) {
            return Object.fromEntries(sessionStore.entries());
          }
          return { [key]: sessionStore.get(key) };
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) {
            sessionStore.set(k, v);
          }
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            sessionStore.delete(k);
          }
        }
      }
    },
    declarativeNetRequest: {
      getSessionRules: async () => [...activeSessionRules],
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        activeSessionRules = activeSessionRules.filter((r) => !removeRuleIds.includes(r.id));
        activeSessionRules.push(...addRules);
      }
    }
  };

  try {
    sessionStore.set('stream_saver_job_job1', { jobId: 'job1' });
    await attachSaverTabDnrRule(42, 9055, 'job1');
    await pruneOrphanedSessionDnrRules();
    // 9055 is tracked by saver tab 42; 9056 is orphaned and pruned
    assert.deepEqual(activeSessionRules.map((r) => r.id), [9055]);

    await detachSaverTabDnrRule(42);
    assert.deepEqual(activeSessionRules, []);
    assert.equal(sessionStore.has('stream_saver_job_job1'), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule scopes extension-initiator rules to request domains with rising priority', async () => {
  const originalChrome = globalThis.chrome;
  const addedRules = [];
  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    declarativeNetRequest: {
      updateSessionRules: async ({ addRules = [] }) => {
        addedRules.push(...addRules);
      }
    }
  };
  try {
    await addTemporaryRefererRule('https://cdn.example.com/a.mp4', 'https://pageA.test/watch', { extensionInitiatorOnly: true });
    await addTemporaryRefererRule('https://cdn.example.com/b.mp4', 'https://pageB.test/watch', { extensionInitiatorOnly: true });
    assert.deepEqual(
      [...addedRules[0].condition.requestDomains].sort(),
      ['cdn.example.com', 'example.com', 'pagea.test']
    );
    assert.equal(addedRules[0].condition.requestDomains.includes('pageb.test'), false);
    assert.ok(addedRules[1].priority > addedRules[0].priority);

    // Two-label host: no parent domain; IPv4 host: no parent domain
    await addTemporaryRefererRule('https://example.org/a.mp4', 'https://example.org/p', { extensionInitiatorOnly: true });
    assert.deepEqual(addedRules[2].condition.requestDomains, ['example.org']);
    await addTemporaryRefererRule('http://10.1.2.3/a.mp4', 'https://example.org/p', { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[3].condition.requestDomains].sort(), ['10.1.2.3', 'example.org']);

    // IPv6 literals are never passed to requestDomains
    await addTemporaryRefererRule('http://[::1]:8080/a.mp4', 'https://example.org/p', { extensionInitiatorOnly: true });
    assert.deepEqual(addedRules[4].condition.requestDomains, ['example.org']);
    await addTemporaryRefererRule('http://[::1]/a.mp4', 'http://[::1]/p', { extensionInitiatorOnly: true });
    assert.equal(addedRules[5].condition.requestDomains, undefined);
    assert.equal(addedRules[5].condition.urlFilter, 'http://[::1]/a.mp4');

    // Tab-scoped rules (Stream Saver) keep the tabIds scope and get no requestDomains
    await addTemporaryRefererRule('https://cdn.example.com/c.mp4', 'https://example.org/p', {
      extensionInitiatorOnly: true,
      tabIds: [7]
    });
    assert.deepEqual(addedRules[6].condition.tabIds, [7]);
    assert.equal(addedRules[6].condition.requestDomains, undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule never scopes requestDomains to a shared hosting suffix or ccSLD', async () => {
  const originalChrome = globalThis.chrome;
  const addedRules = [];
  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    declarativeNetRequest: {
      updateSessionRules: async ({ addRules = [] }) => {
        addedRules.push(...addRules);
      }
    }
  };
  try {
    const referer = 'https://page.test/watch';
    await addTemporaryRefererRule('https://d123.cloudfront.net/a.mp4', referer, { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[0].condition.requestDomains].sort(), ['d123.cloudfront.net', 'page.test']);
    await addTemporaryRefererRule('https://news.bbc.co.uk/a.mp4', referer, { extensionInitiatorOnly: true });
    // The registrable parent bbc.co.uk is kept; only the public suffix co.uk is excluded (see bbc.co.uk below)
    assert.deepEqual([...addedRules[1].condition.requestDomains].sort(), ['bbc.co.uk', 'news.bbc.co.uk', 'page.test']);
    await addTemporaryRefererRule('https://bucket.s3.amazonaws.com/a.mp4', referer, { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[2].condition.requestDomains].sort(), ['bucket.s3.amazonaws.com', 'page.test']);
    await addTemporaryRefererRule('https://a.b.cloudfront.net/a.mp4', referer, { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[3].condition.requestDomains].sort(), ['a.b.cloudfront.net', 'page.test']);
    await addTemporaryRefererRule('https://bbc.co.uk/a.mp4', referer, { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[4].condition.requestDomains].sort(), ['bbc.co.uk', 'page.test']);
    // A regular registrable parent is still kept
    await addTemporaryRefererRule('https://cdn.example.com/a.mp4', referer, { extensionInitiatorOnly: true });
    assert.deepEqual([...addedRules[5].condition.requestDomains].sort(), ['cdn.example.com', 'example.com', 'page.test']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule re-seeds the priority counter above surviving session rules after a restart', async () => {
  const originalChrome = globalThis.chrome;
  const addedRules = [];
  const survivingPriority = 50;
  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    declarativeNetRequest: {
      getSessionRules: async () => [{ id: 9005, priority: survivingPriority }],
      updateSessionRules: async ({ addRules = [] }) => {
        addedRules.push(...addRules);
      }
    }
  };
  try {
    // A fresh module instance simulates a service-worker restart (counters back to zero)
    const fresh = await import(`../src/background/dnr_manager.js?restart=${Date.now()}`);
    await fresh.addTemporaryRefererRule('https://example.org/a.mp4', 'https://page.test/p');
    assert.ok(addedRules[0].priority > survivingPriority);
    assert.ok(addedRules[0].id > 9005);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

const FIREFOX_ADDON_ID = 'media-harvest@julienbombled.dev';
const FIREFOX_EXTENSION_HOST = '11111111-2222-3333-4444-555555555555';

/**
 * Installs a chrome stub that records the session rules added through declarativeNetRequest.
 * @param {object} runtime
 * @returns {{ addedRules: object[] }}
 */
function installRuleRecorder(runtime) {
  const addedRules = [];
  globalThis.chrome = {
    runtime,
    declarativeNetRequest: {
      updateSessionRules: async ({ addRules = [] }) => {
        addedRules.push(...addRules);
      }
    }
  };
  return { addedRules };
}

test('the extension initiator host equals runtime.id on Chrome and the moz-extension UUID on Firefox', async () => {
  const originalChrome = globalThis.chrome;
  try {
    installRuleRecorder({ id: 'abcdefghijklmnopabcdefghijklmnop', getURL: (rel) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${rel}` });
    assert.equal(resolveExtensionInitiatorHost(), 'abcdefghijklmnopabcdefghijklmnop');
    installRuleRecorder({ id: FIREFOX_ADDON_ID, getURL: (rel) => `moz-extension://${FIREFOX_EXTENSION_HOST}/${rel}` });
    assert.equal(resolveExtensionInitiatorHost(), FIREFOX_EXTENSION_HOST);
    installRuleRecorder({ id: 'only_an_id' });
    assert.equal(resolveExtensionInitiatorHost(), 'only_an_id');
    installRuleRecorder({ id: 'throwing_id', getURL: () => { throw new Error('unavailable'); } });
    assert.equal(resolveExtensionInitiatorHost(), 'throwing_id');
    installRuleRecorder({});
    assert.equal(resolveExtensionInitiatorHost(), '');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule keeps the Chrome rule content and uses the UUID host on Firefox', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const chromeLike = installRuleRecorder({ id: 'test_extension_id', getURL: (rel) => `chrome-extension://test_extension_id/${rel}` });
    await addTemporaryRefererRule('https://cdn.example.com/a.mp4', 'https://page.test/watch', { extensionInitiatorOnly: true });
    assert.deepEqual(chromeLike.addedRules[0].condition, {
      urlFilter: '*://*/*',
      initiatorDomains: ['test_extension_id'],
      resourceTypes: ['xmlhttprequest', 'media', 'other'],
      requestDomains: ['cdn.example.com', 'example.com', 'page.test']
    });

    const firefoxLike = installRuleRecorder({ id: FIREFOX_ADDON_ID, getURL: (rel) => `moz-extension://${FIREFOX_EXTENSION_HOST}/${rel}` });
    await addTemporaryRefererRule('https://cdn.example.com/a.mp4', 'https://page.test/watch', { extensionInitiatorOnly: true });
    assert.deepEqual(firefoxLike.addedRules[0].condition.initiatorDomains, [FIREFOX_EXTENSION_HOST]);
    assert.deepEqual(firefoxLike.addedRules[0].condition.requestDomains, ['cdn.example.com', 'example.com', 'page.test']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule adds the hosts of related URLs (variants, audio) to requestDomains', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const { addedRules } = installRuleRecorder({ id: 'test_extension_id' });
    await addTemporaryRefererRule('https://cdn.example.com/master.m3u8', 'https://page.test/watch', {
      extensionInitiatorOnly: true,
      relatedUrls: [
        'https://video.other-cdn.net/v/720.m3u8',
        'https://audio.third.org/a/en.m3u8',
        'not a url',
        'blob:https://x.test/abc',
        ''
      ]
    });
    assert.deepEqual([...addedRules[0].condition.requestDomains].sort(), [
      'audio.third.org',
      'cdn.example.com',
      'example.com',
      'page.test',
      'video.other-cdn.net'
    ]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('addTemporaryRefererRule bounds the related hosts and never falls back to an unscoped rule', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const { addedRules } = installRuleRecorder({ id: 'test_extension_id' });
    const related = Array.from({ length: 200 }, (_, i) => `https://h${i}.cdn${i}.example/seg.ts`);
    await addTemporaryRefererRule('https://cdn.example.com/master.m3u8', 'https://page.test/watch', {
      extensionInitiatorOnly: true,
      relatedUrls: related
    });
    const { condition } = addedRules[0];
    assert.ok(condition.requestDomains.length > 3 && condition.requestDomains.length < 100);
    assert.deepEqual(condition.initiatorDomains, ['test_extension_id']);
    assert.ok(condition.requestDomains.includes('cdn.example.com'));
    assert.ok(condition.requestDomains.includes('page.test'));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('two concurrent jobs with different related hosts keep separate rules and domain sets', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const { addedRules } = installRuleRecorder({ id: 'test_extension_id' });
    const first = await withTemporaryRefererRule('https://a.one.test/m.m3u8', 'https://one.test/p', async () => {
      const second = await addTemporaryRefererRule('https://b.two.test/m.m3u8', 'https://two.test/p', {
        extensionInitiatorOnly: true,
        relatedUrls: ['https://seg.two-cdn.test/s.ts']
      });
      return second;
    }, { extensionInitiatorOnly: true, relatedUrls: ['https://seg.one-cdn.test/s.ts'] });
    assert.equal(addedRules.length, 2);
    assert.notEqual(addedRules[0].id, addedRules[1].id);
    assert.equal(typeof first, 'number');
    const oneDomains = addedRules[0].condition.requestDomains;
    const twoDomains = addedRules[1].condition.requestDomains;
    assert.equal(oneDomains.includes('seg.one-cdn.test'), true);
    assert.equal(oneDomains.includes('seg.two-cdn.test'), false);
    assert.equal(twoDomains.includes('seg.two-cdn.test'), true);
    assert.equal(twoDomains.includes('seg.one-cdn.test'), false);
    assert.equal(addedRules[0].action.requestHeaders[0].value, 'https://one.test/p');
    assert.equal(addedRules[1].action.requestHeaders[0].value, 'https://two.test/p');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('related URLs add their exact host only, never the parent domain', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const { addedRules } = installRuleRecorder({ id: 'test_extension_id' });
    await addTemporaryRefererRule('https://cdn.example.com/m.m3u8', 'https://page.test/p', {
      extensionInitiatorOnly: true,
      relatedUrls: ['https://cdn1.example-cdn.net/s.ts']
    });
    const domains = addedRules[0].condition.requestDomains;
    assert.equal(domains.includes('cdn1.example-cdn.net'), true);
    assert.equal(domains.includes('example-cdn.net'), false);
    // Target host keeps its parent domain
    assert.equal(domains.includes('example.com'), true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('concurrent jobs with related hosts on sibling subdomains get disjoint related entries', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const { addedRules } = installRuleRecorder({ id: 'test_extension_id' });
    await addTemporaryRefererRule('https://a.one.test/m.m3u8', 'https://one-page.test/p', {
      extensionInitiatorOnly: true,
      relatedUrls: ['https://cdn1.shared-cdn.net/s.ts']
    });
    await addTemporaryRefererRule('https://b.two.test/m.m3u8', 'https://two-page.test/p', {
      extensionInitiatorOnly: true,
      relatedUrls: ['https://cdn2.shared-cdn.net/s.ts']
    });
    const [one, two] = addedRules.map((rule) => rule.condition.requestDomains);
    assert.equal(one.some((d) => two.includes(d) && d.endsWith('shared-cdn.net')), false);
    assert.equal(one.includes('shared-cdn.net') || two.includes('shared-cdn.net'), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
