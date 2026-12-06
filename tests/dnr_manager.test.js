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
