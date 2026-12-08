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
  createOffscreenTransport,
  hasOffscreenDocumentApi,
  requestRefererScopeExtension,
  setLocalRefererScopeHandler
} from '../src/background/offscreen_transport.js';
import {
  FIREFOX_BACKGROUND_PAGE_PATH,
  LIMITS,
  MESSAGE_TYPES,
  OFFSCREEN_DOCUMENT_JUSTIFICATION,
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_DOCUMENT_REASONS,
  OFFSCREEN_TRANSPORT_MODES
} from '../src/config/constants.js';

const EXT_ID = 'test-extension-id';
const BASE_URL = 'moz-extension://abc/';

function makeChrome({ withOffscreen = false, contexts = [], withPlatformInfo = true } = {}) {
  const calls = { getContexts: [], createDocument: [], closeDocument: 0, sendMessage: [], platformInfo: 0, listeners: [] };
  const runtime = {
    id: EXT_ID,
    getURL: (p) => BASE_URL + p,
    getContexts: async (query) => {
      calls.getContexts.push(query);
      return contexts;
    },
    sendMessage: (message) => {
      calls.sendMessage.push(message);
      return Promise.resolve({ ok: true });
    },
    onMessage: { addListener: (fn) => calls.listeners.push(fn) }
  };
  if (withPlatformInfo) {
    runtime.getPlatformInfo = () => {
      calls.platformInfo += 1;
      return Promise.resolve({});
    };
  }
  const chromeApi = { runtime };
  if (withOffscreen) {
    chromeApi.offscreen = {
      createDocument: async (args) => { calls.createDocument.push(args); },
      closeDocument: async () => { calls.closeDocument += 1; }
    };
  }
  return { chromeApi, calls };
}

function makeTimers() {
  const timers = { set: [], cleared: [] };
  return {
    timers,
    setIntervalFn: (fn, ms) => {
      const handle = { fn, ms };
      timers.set.push(handle);
      return handle;
    },
    clearIntervalFn: (handle) => timers.cleared.push(handle)
  };
}

function makeModule(dispatch) {
  const state = { loads: 0, inits: 0, sinks: [], dispatched: [], order: [] };
  const mod = {
    initOffscreenRuntime: async () => { state.inits += 1; state.order.push('init'); },
    setLocalMessageSink: (sink) => state.sinks.push(sink),
    dispatchOffscreenMessage: (message, sender, respond) => {
      state.order.push('dispatch');
      state.dispatched.push({ message, sender });
      return dispatch(message, sender, respond);
    }
  };
  const load = async () => { state.loads += 1; state.order.push('load'); return mod; };
  return { state, load };
}

function build(chromeApi, load, extra = {}) {
  const t = makeTimers();
  const transport = createOffscreenTransport({
    getChrome: () => chromeApi,
    documentPath: OFFSCREEN_DOCUMENT_PATH,
    loadInProcessModule: load,
    inProcessSenderPath: FIREFOX_BACKGROUND_PAGE_PATH,
    keepAliveIntervalMs: LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS,
    setIntervalFn: t.setIntervalFn,
    clearIntervalFn: t.clearIntervalFn,
    ...extra
  });
  return { transport, timers: t.timers };
}

const echo = (message, sender, respond) => { respond({ echoed: message }); return false; };

test('hasOffscreenDocumentApi detects createDocument only', () => {
  assert.equal(hasOffscreenDocumentApi(makeChrome({ withOffscreen: true }).chromeApi), true);
  assert.equal(hasOffscreenDocumentApi(makeChrome().chromeApi), false);
  assert.equal(hasOffscreenDocumentApi({ runtime: { getContexts() {} }, offscreen: {} }), false);
  assert.equal(hasOffscreenDocumentApi(undefined), false);
  assert.equal(hasOffscreenDocumentApi(null), false);
});

test('mode defaults from the chrome API and can be overridden', () => {
  const m = makeModule(echo);
  assert.equal(build(makeChrome({ withOffscreen: true }).chromeApi, m.load).transport.mode, OFFSCREEN_TRANSPORT_MODES.DOCUMENT);
  assert.equal(build(makeChrome().chromeApi, m.load).transport.mode, OFFSCREEN_TRANSPORT_MODES.IN_PROCESS);
  assert.equal(
    build(makeChrome().chromeApi, m.load, { mode: OFFSCREEN_TRANSPORT_MODES.DOCUMENT }).transport.mode,
    OFFSCREEN_TRANSPORT_MODES.DOCUMENT
  );
});

test('document mode: ensureReady queries contexts then creates the document', async () => {
  const { chromeApi, calls } = makeChrome({ withOffscreen: true });
  const m = makeModule(echo);
  const { transport } = build(chromeApi, m.load);
  await transport.ensureReady();
  assert.deepEqual(calls.getContexts, [{
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [BASE_URL + OFFSCREEN_DOCUMENT_PATH]
  }]);
  assert.deepEqual(calls.createDocument, [{
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [...OFFSCREEN_DOCUMENT_REASONS],
    justification: OFFSCREEN_DOCUMENT_JUSTIFICATION
  }]);
  assert.equal(m.state.loads, 0);
});

test('document mode: ensureReady skips createDocument when a context exists', async () => {
  const { chromeApi, calls } = makeChrome({ withOffscreen: true, contexts: [{}] });
  const { transport } = build(chromeApi, makeModule(echo).load);
  await transport.ensureReady();
  assert.equal(calls.createDocument.length, 0);
});

test('document mode: send passes the same message object and returns the runtime promise', async () => {
  const { chromeApi, calls } = makeChrome({ withOffscreen: true });
  const { transport } = build(chromeApi, makeModule(echo).load);
  const message = { target: 'offscreen', type: 'X' };
  assert.deepEqual(await transport.send(message), { ok: true });
  assert.equal(calls.sendMessage[0], message);
});

test('document mode: isAlive, close, keep-alive, bridge and module loading', async () => {
  const alive = makeChrome({ withOffscreen: true, contexts: [{}] });
  const m = makeModule(echo);
  const a = build(alive.chromeApi, m.load);
  assert.equal(await a.transport.isAlive(), true);
  await a.transport.close();
  assert.equal(alive.calls.closeDocument, 1);

  const dead = makeChrome({ withOffscreen: true });
  assert.equal(await build(dead.chromeApi, m.load).transport.isAlive(), false);

  const release = a.transport.holdKeepAlive();
  release();
  assert.equal(a.timers.set.length, 0);
  a.transport.registerBridgeListener();
  assert.equal(alive.calls.listeners.length, 0);
  assert.equal(m.state.loads, 0);
});

test('in-process: module loaded once for concurrent ensureReady, init before dispatch, sink set', async () => {
  const { chromeApi } = makeChrome();
  const m = makeModule(echo);
  const sink = () => {};
  const { transport } = build(chromeApi, m.load, { onLocalMessage: sink });
  await Promise.all([transport.ensureReady(), transport.ensureReady()]);
  assert.equal(m.state.loads, 1);
  assert.equal(m.state.inits, 1);
  assert.deepEqual(m.state.sinks, [sink]);
  await transport.send({ a: 1 });
  assert.deepEqual(m.state.order, ['load', 'init', 'dispatch']);
  assert.equal(m.state.loads, 1);
});

test('in-process: load failure rejects and a later call retries', async () => {
  const { chromeApi } = makeChrome();
  const boom = new Error('load failed');
  let attempts = 0;
  const m = makeModule(echo);
  const load = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw boom;
    }
    return m.load();
  };
  const { transport } = build(chromeApi, load);
  await assert.rejects(transport.ensureReady(), (err) => err === boom);
  assert.equal(await transport.isAlive(), false);
  await transport.ensureReady();
  assert.equal(attempts, 2);
  assert.equal(await transport.isAlive(), true);
});

test('in-process: send resolves synchronous, async, and no-response outcomes', async () => {
  const { chromeApi } = makeChrome();
  const sync = build(chromeApi, makeModule(echo).load).transport;
  assert.deepEqual(await sync.send({ a: 1 }), { echoed: { a: 1 } });

  const asyncT = build(chromeApi, makeModule((msg, sender, respond) => {
    setTimeout(() => respond({ late: true }), 5);
    return true;
  }).load).transport;
  assert.deepEqual(await asyncT.send({}), { late: true });

  const none = build(chromeApi, makeModule(() => false).load).transport;
  assert.equal(await none.send({}), undefined);

  const first = build(chromeApi, makeModule((msg, sender, respond) => {
    respond({ n: 1 });
    respond({ n: 2 });
    return true;
  }).load).transport;
  assert.deepEqual(await first.send({}), { n: 1 });
});

test('in-process: synchronous throw rejects', async () => {
  const { chromeApi } = makeChrome();
  const err = new Error('sync');
  const { transport } = build(chromeApi, makeModule(() => { throw err; }).load);
  await assert.rejects(transport.send({}), (e) => e === err);
});

test('in-process: message and response are clones', async () => {
  const { chromeApi } = makeChrome();
  const shared = { nested: { v: 1 } };
  const m = makeModule((msg, sender, respond) => {
    msg.nested.v = 99;
    respond(shared);
    shared.nested.v = 42;
    return false;
  });
  const { transport } = build(chromeApi, m.load);
  const message = { nested: { v: 1 } };
  const response = await transport.send(message);
  assert.equal(message.nested.v, 1);
  assert.notEqual(m.state.dispatched[0].message, message);
  assert.equal(response.nested.v, 1);
  response.nested.v = 7;
  assert.equal(shared.nested.v, 42);
});

test('in-process: sender is { id, url } built from runtime', async () => {
  const { chromeApi } = makeChrome();
  const m = makeModule(echo);
  const { transport } = build(chromeApi, m.load);
  await transport.send({});
  assert.deepEqual(m.state.dispatched[0].sender, {
    id: EXT_ID,
    url: BASE_URL + FIREFOX_BACKGROUND_PAGE_PATH
  });
});

test('in-process: isAlive false before and true after load, close is a no-op', async () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, makeModule(echo).load);
  assert.equal(await transport.isAlive(), false);
  await transport.ensureReady();
  assert.equal(await transport.isAlive(), true);
  await transport.close();
  assert.equal(await transport.isAlive(), true);
  assert.equal(calls.closeDocument, 0);
});

test('keep-alive: ref counted with a single interval that pings getPlatformInfo', () => {
  const { chromeApi, calls } = makeChrome();
  const { transport, timers } = build(chromeApi, makeModule(echo).load);
  const r1 = transport.holdKeepAlive();
  const r2 = transport.holdKeepAlive();
  assert.equal(timers.set.length, 1);
  assert.equal(timers.set[0].ms, LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS);
  timers.set[0].fn();
  assert.equal(calls.platformInfo, 1);
  r1();
  assert.equal(timers.cleared.length, 0);
  r1();
  assert.equal(timers.cleared.length, 0);
  r2();
  assert.deepEqual(timers.cleared, [timers.set[0]]);
  r2();
  assert.equal(timers.cleared.length, 1);
  transport.holdKeepAlive();
  assert.equal(timers.set.length, 2);
});

test('keep-alive: missing getPlatformInfo does not throw', () => {
  const { chromeApi } = makeChrome({ withPlatformInfo: false });
  const { transport, timers } = build(chromeApi, makeModule(echo).load);
  transport.holdKeepAlive();
  assert.doesNotThrow(() => timers.set[0].fn());
});

test('bridge listener: ignores messages not targeting offscreen', () => {
  const { chromeApi, calls } = makeChrome();
  const m = makeModule(echo);
  const { transport } = build(chromeApi, m.load);
  transport.registerBridgeListener();
  const listener = calls.listeners[0];
  assert.equal(listener({ type: 'X' }, {}, () => {}), false);
  assert.equal(listener(null, {}, () => {}), false);
  assert.equal(listener({ target: 'other' }, {}, () => {}), false);
  assert.equal(m.state.loads, 0);
});

test('bridge listener: dispatches with the real sender and responds', async () => {
  const { chromeApi, calls } = makeChrome();
  const m = makeModule((msg, sender, respond) => {
    setTimeout(() => respond({ ok: true }), 1);
    return true;
  });
  const { transport } = build(chromeApi, m.load);
  transport.registerBridgeListener();
  const sender = { id: 'x', url: 'moz-extension://abc/popup.html' };
  const message = { target: 'offscreen', type: 'T' };
  const response = await new Promise((resolve) => {
    assert.equal(calls.listeners[0](message, sender, resolve), true);
  });
  assert.deepEqual(response, { ok: true });
  assert.equal(m.state.dispatched[0].sender, sender);
  assert.equal(m.state.dispatched[0].message, message);
});

test('bridge listener: responds undefined when dispatch returns false without responding', async () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, makeModule(() => false).load);
  transport.registerBridgeListener();
  const response = await new Promise((resolve) => {
    calls.listeners[0]({ target: 'offscreen' }, {}, resolve);
  });
  assert.equal(response, undefined);
});

test('bridge listener: responds OFFSCREEN_UNAVAILABLE on load failure', async () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, async () => { throw new Error('nope'); });
  transport.registerBridgeListener();
  const response = await new Promise((resolve) => {
    calls.listeners[0]({ target: 'offscreen' }, {}, resolve);
  });
  assert.deepEqual(response, { ok: false, error: 'OFFSCREEN_UNAVAILABLE' });
});

test('bridge listener: registering twice adds one listener', () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, makeModule(echo).load);
  transport.registerBridgeListener();
  transport.registerBridgeListener();
  assert.equal(calls.listeners.length, 1);
});

test('document mode: sendIfAlive behaves exactly like send, without a getContexts check', async () => {
  const { chromeApi, calls } = makeChrome({ withOffscreen: true });
  const { transport } = build(chromeApi, makeModule(echo).load);
  const message = { type: 'x' };
  assert.deepEqual(await transport.sendIfAlive(message), { ok: true });
  assert.equal(calls.sendMessage[0], message);
  assert.equal(calls.getContexts.length, 0);
});

test('in-process: sendIfAlive resolves undefined without loading the module before first use', async () => {
  const { chromeApi } = makeChrome();
  const m = makeModule(echo);
  const { transport } = build(chromeApi, m.load);
  assert.equal(await transport.sendIfAlive({ a: 1 }), undefined);
  assert.equal(m.state.loads, 0);
  assert.equal(m.state.dispatched.length, 0);
});

test('in-process: sendIfAlive dispatches once the module is loaded', async () => {
  const { chromeApi } = makeChrome();
  const m = makeModule(echo);
  const { transport } = build(chromeApi, m.load);
  await transport.ensureReady();
  assert.deepEqual(await transport.sendIfAlive({ a: 1 }), { echoed: { a: 1 } });
  assert.equal(m.state.loads, 1);
});

test('bridge listener: a synchronous dispatch throw responds with its message', async () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, makeModule(() => { throw new Error('handler exploded'); }).load);
  transport.registerBridgeListener();
  const response = await new Promise((resolve) => {
    calls.listeners[0]({ target: 'offscreen' }, {}, resolve);
  });
  assert.deepEqual(response, { ok: false, error: 'handler exploded' });
});

test('bridge listener: a synchronous throw without a message falls back to OFFSCREEN_UNAVAILABLE', async () => {
  const { chromeApi, calls } = makeChrome();
  const { transport } = build(chromeApi, makeModule(() => { throw null; }).load);
  transport.registerBridgeListener();
  const response = await new Promise((resolve) => {
    calls.listeners[0]({ target: 'offscreen' }, {}, resolve);
  });
  assert.deepEqual(response, { ok: false, error: 'OFFSCREEN_UNAVAILABLE' });
});

/**
 * Fake timers: setTimeoutFn records the callback so a test can fire it by hand.
 * @returns {{ pending: Map<number, Function>, cleared: number[], setTimeoutFn: Function, clearTimeoutFn: Function, delays: number[] }}
 */
function makeTimeoutFakes() {
  const pending = new Map();
  const cleared = [];
  const delays = [];
  let next = 1;
  return {
    pending,
    cleared,
    delays,
    setTimeoutFn: (fn, ms) => {
      const id = next;
      next += 1;
      pending.set(id, fn);
      delays.push(ms);
      return id;
    },
    clearTimeoutFn: (id) => {
      cleared.push(id);
      pending.delete(id);
    }
  };
}

test('requestRefererScopeExtension resolves the acknowledgement and clears its timer', async () => {
  const fakes = makeTimeoutFakes();
  const sent = [];
  const result = await requestRefererScopeExtension('req-1', ['https://seg.example.net/a.ts'], {
    setTimeoutFn: fakes.setTimeoutFn,
    clearTimeoutFn: fakes.clearTimeoutFn,
    sendMessageFn: async (message) => {
      sent.push(message);
      return { ok: true, added: 2 };
    }
  });
  assert.deepEqual(result, { ok: true, added: 2 });
  assert.deepEqual(sent, [{
    type: MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE,
    requestId: 'req-1',
    urls: ['https://seg.example.net/a.ts']
  }]);
  assert.deepEqual(fakes.delays, [LIMITS.REFERER_SCOPE_EXTEND_TIMEOUT_MS]);
  assert.equal(fakes.cleared.length, 1);
  assert.equal(fakes.pending.size, 0);
});

test('requestRefererScopeExtension resolves { ok: false } on timeout without real waiting', async () => {
  const fakes = makeTimeoutFakes();
  const promise = requestRefererScopeExtension('req-2', ['https://seg.example.net/a.ts'], {
    setTimeoutFn: fakes.setTimeoutFn,
    clearTimeoutFn: fakes.clearTimeoutFn,
    sendMessageFn: () => new Promise(() => {})
  });
  assert.equal(fakes.pending.size, 1);
  [...fakes.pending.values()][0]();
  assert.deepEqual(await promise, { ok: false });
});

test('requestRefererScopeExtension never rejects: errors and malformed answers become { ok: false }', async () => {
  const fakes = makeTimeoutFakes();
  const base = { setTimeoutFn: fakes.setTimeoutFn, clearTimeoutFn: fakes.clearTimeoutFn };
  assert.deepEqual(await requestRefererScopeExtension('r', [], { ...base, sendMessageFn: async () => { throw new Error('x'); } }), { ok: false });
  assert.deepEqual(await requestRefererScopeExtension('r', [], { ...base, sendMessageFn: () => { throw new Error('sync'); } }), { ok: false });
  assert.deepEqual(await requestRefererScopeExtension('r', [], { ...base, sendMessageFn: async () => undefined }), { ok: false });
  assert.deepEqual(await requestRefererScopeExtension('r', [], { ...base, sendMessageFn: async () => ({ ok: true, added: 'many' }) }), { ok: false });
  assert.deepEqual(await requestRefererScopeExtension('r', [], { ...base, sendMessageFn: async () => ({ ok: false }) }), { ok: false });
});

test('requestRefererScopeExtension uses runtime.sendMessage when no local handler is set', async () => {
  const { chromeApi, calls } = makeChrome({ withOffscreen: true });
  const previous = globalThis.chrome;
  globalThis.chrome = chromeApi;
  setLocalRefererScopeHandler(null);
  try {
    const fakes = makeTimeoutFakes();
    const result = await requestRefererScopeExtension('req-3', ['https://s.example.net/a.ts'], {
      setTimeoutFn: fakes.setTimeoutFn,
      clearTimeoutFn: fakes.clearTimeoutFn
    });
    assert.deepEqual(result, { ok: false });
    assert.equal(calls.sendMessage.length, 1);
    assert.equal(calls.sendMessage[0].type, MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE);
  } finally {
    globalThis.chrome = previous;
  }
});

test('in-process (Firefox) transport routes the extension request to the local handler with the background page sender', async () => {
  const { chromeApi, calls } = makeChrome();
  const handled = [];
  const { transport } = build(chromeApi, makeModule(echo).load, {
    onExtendRefererScope: async (message, sender) => {
      handled.push({ message, sender });
      return { ok: true, added: 3 };
    }
  });
  assert.equal(transport.mode, OFFSCREEN_TRANSPORT_MODES.IN_PROCESS);
  const previous = globalThis.chrome;
  globalThis.chrome = chromeApi;
  try {
    const fakes = makeTimeoutFakes();
    const result = await requestRefererScopeExtension('req-4', ['https://s.example.net/a.ts'], {
      setTimeoutFn: fakes.setTimeoutFn,
      clearTimeoutFn: fakes.clearTimeoutFn
    });
    assert.deepEqual(result, { ok: true, added: 3 });
    assert.equal(calls.sendMessage.length, 0);
    assert.equal(handled.length, 1);
    assert.equal(handled[0].message.requestId, 'req-4');
    assert.deepEqual(handled[0].sender, { id: EXT_ID, url: BASE_URL + FIREFOX_BACKGROUND_PAGE_PATH });
  } finally {
    globalThis.chrome = previous;
    setLocalRefererScopeHandler(null);
  }
});

test('document-mode transport never installs the local referer scope handler', async () => {
  setLocalRefererScopeHandler(null);
  const { chromeApi, calls } = makeChrome({ withOffscreen: true });
  build(chromeApi, makeModule(echo).load, { onExtendRefererScope: async () => ({ ok: true, added: 9 }) });
  const previous = globalThis.chrome;
  globalThis.chrome = chromeApi;
  try {
    const fakes = makeTimeoutFakes();
    await requestRefererScopeExtension('req-5', [], { setTimeoutFn: fakes.setTimeoutFn, clearTimeoutFn: fakes.clearTimeoutFn });
    assert.equal(calls.sendMessage.length, 1);
  } finally {
    globalThis.chrome = previous;
  }
});
