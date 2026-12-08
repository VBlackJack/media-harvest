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


import {
  FIREFOX_BACKGROUND_PAGE_PATH,
  OFFSCREEN_CONTEXT_TYPE,
  OFFSCREEN_DOCUMENT_JUSTIFICATION,
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_DOCUMENT_REASONS,
  OFFSCREEN_MESSAGE_TARGET,
  OFFSCREEN_TRANSPORT_MODES,
  OFFSCREEN_UNAVAILABLE_ERROR,
  LIMITS,
  MESSAGE_TYPES
} from '../config/constants.js';

/**
 * In-process handler for referer scope extension requests. Set only on Firefox, where the offscreen
 * logic runs inside the background page and runtime.sendMessage cannot loop back to its own listener.
 * @type {((message: any) => Promise<any>) | null}
 */
let localRefererScopeHandler = null;

/**
 * Sets (or clears) the in-process handler that answers referer scope extension requests.
 * @param {((message: any) => Promise<any>) | null | undefined} handler
 * @returns {void}
 */
export function setLocalRefererScopeHandler(handler) {
  localRefererScopeHandler = typeof handler === 'function' ? handler : null;
}

/**
 * Asks the background to add the hosts of the given URLs to the Referer rule of a running job.
 * Routes to the in-process handler on Firefox and through runtime.sendMessage elsewhere. Bounded by
 * LIMITS.REFERER_SCOPE_EXTEND_TIMEOUT_MS and never rejects: any error or timeout resolves { ok: false },
 * so a caller can always proceed as it did before this request existed.
 * @param {string} requestId Job request id.
 * @param {string[]} urls URLs whose hosts need the Referer.
 * @param {{
 *   timeoutMs?: number,
 *   setTimeoutFn?: Function,
 *   clearTimeoutFn?: Function,
 *   sendMessageFn?: (message: any) => Promise<any>
 * }} [options] Test seams.
 * @returns {Promise<{ ok: boolean, added?: number }>}
 */
export function requestRefererScopeExtension(requestId, urls, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : LIMITS.REFERER_SCOPE_EXTEND_TIMEOUT_MS;
  const setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeoutFn(timer);
      }
      resolve(value);
    };
    const normalize = (response) => (
      response && response.ok === true && Number.isFinite(response.added)
        ? { ok: true, added: response.added }
        : { ok: false }
    );
    timer = setTimeoutFn(() => finish({ ok: false }), timeoutMs);
    try {
      const message = { type: MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE, requestId, urls };
      let pending;
      if (typeof options.sendMessageFn === 'function') {
        pending = options.sendMessageFn(message);
      } else if (localRefererScopeHandler) {
        pending = localRefererScopeHandler(structuredClone(message));
      } else {
        pending = globalThis.chrome.runtime.sendMessage(message);
      }
      Promise.resolve(pending).then((response) => finish(normalize(response)), () => finish({ ok: false }));
    } catch {
      finish({ ok: false });
    }
  });
}

/**
 * Tells whether the browser exposes the Chrome offscreen document API. Firefox has
 * runtime.getContexts but no offscreen namespace, so only createDocument is trusted.
 * @param {any} chromeApi
 * @returns {boolean}
 */
export function hasOffscreenDocumentApi(chromeApi) {
  return Boolean(chromeApi && chromeApi.offscreen && typeof chromeApi.offscreen.createDocument === 'function');
}

/**
 * Creates the transport used by the background to reach the offscreen handlers: a real offscreen
 * document on Chrome, or in-process dispatch inside the background page on Firefox.
 * @param {{
 *   getChrome?: () => any,
 *   documentPath?: string,
 *   loadInProcessModule: () => Promise<{
 *     dispatchOffscreenMessage: (message: any, sender: any, sendResponse: (response?: any) => void) => any,
 *     setLocalMessageSink: (sink: ((message: any) => void) | null) => void,
 *     initOffscreenRuntime: () => Promise<any>
 *   }>,
 *   inProcessSenderPath?: string,
 *   onLocalMessage?: (message: any) => void,
 *   onExtendRefererScope?: (message: any, sender: any) => Promise<any>,
 *   keepAliveIntervalMs?: number,
 *   setIntervalFn?: Function,
 *   clearIntervalFn?: Function,
 *   mode?: string
 * }} deps
 * @returns {{
 *   mode: string,
 *   ensureReady: () => Promise<void>,
 *   send: (message: any) => Promise<any>,
 *   sendIfAlive: (message: any) => Promise<any>,
 *   isAlive: () => Promise<boolean>,
 *   close: () => Promise<void>,
 *   holdKeepAlive: () => () => void,
 *   registerBridgeListener: () => void
 * }}
 */
export function createOffscreenTransport(deps) {
  const getChrome = typeof deps.getChrome === 'function' ? deps.getChrome : () => globalThis.chrome;
  const documentPath = deps.documentPath || OFFSCREEN_DOCUMENT_PATH;
  const loadInProcessModule = deps.loadInProcessModule;
  const inProcessSenderPath = deps.inProcessSenderPath || FIREFOX_BACKGROUND_PAGE_PATH;
  const onLocalMessage = typeof deps.onLocalMessage === 'function' ? deps.onLocalMessage : () => {};
  const keepAliveIntervalMs = typeof deps.keepAliveIntervalMs === 'number'
    ? deps.keepAliveIntervalMs
    : LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS;
  const setIntervalFn = typeof deps.setIntervalFn === 'function' ? deps.setIntervalFn : setInterval;
  const clearIntervalFn = typeof deps.clearIntervalFn === 'function' ? deps.clearIntervalFn : clearInterval;
  const mode = deps.mode || (hasOffscreenDocumentApi(getChrome())
    ? OFFSCREEN_TRANSPORT_MODES.DOCUMENT
    : OFFSCREEN_TRANSPORT_MODES.IN_PROCESS);
  const isDocumentMode = mode === OFFSCREEN_TRANSPORT_MODES.DOCUMENT;
  if (!isDocumentMode && typeof deps.onExtendRefererScope === 'function') {
    const api = getChrome();
    setLocalRefererScopeHandler((message) => deps.onExtendRefererScope(
      message,
      { id: api.runtime.id, url: api.runtime.getURL(inProcessSenderPath) }
    ));
  }

  let modulePromise = null;
  let moduleLoaded = false;
  let keepAliveHolds = 0;
  let keepAliveTimer = null;
  let bridgeRegistered = false;

  /**
   * Queries the offscreen document contexts (document mode).
   * @returns {Promise<any[]>}
   */
  async function getDocumentContexts() {
    const api = getChrome();
    const contexts = await api.runtime.getContexts({
      contextTypes: [OFFSCREEN_CONTEXT_TYPE],
      documentUrls: [api.runtime.getURL(documentPath)]
    });
    return contexts || [];
  }

  /**
   * Loads and initializes the in-process offscreen module once; a failure clears the cache.
   * @returns {Promise<any>}
   */
  function ensureInProcessModule() {
    if (!modulePromise) {
      modulePromise = (async () => {
        const mod = await loadInProcessModule();
        await mod.initOffscreenRuntime();
        mod.setLocalMessageSink(onLocalMessage);
        moduleLoaded = true;
        return mod;
      })();
      modulePromise.catch(() => {
        modulePromise = null;
        moduleLoaded = false;
      });
    }
    return modulePromise;
  }

  /**
   * Makes sure the offscreen runtime can receive messages.
   * @returns {Promise<void>}
   */
  async function ensureReady() {
    if (isDocumentMode) {
      const contexts = await getDocumentContexts();
      if (contexts.length > 0) {
        return;
      }
      await getChrome().offscreen.createDocument({
        url: documentPath,
        reasons: [...OFFSCREEN_DOCUMENT_REASONS],
        justification: OFFSCREEN_DOCUMENT_JUSTIFICATION
      });
      return;
    }
    await ensureInProcessModule();
  }

  /**
   * Dispatches a message to the in-process handlers and resolves with their single response.
   * @param {any} mod
   * @param {any} message
   * @param {any} sender
   * @returns {Promise<any>}
   */
  function dispatchInProcess(mod, message, sender) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const respond = (response) => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          resolve(structuredClone(response));
        } catch (error) {
          reject(error);
        }
      };
      try {
        const handled = mod.dispatchOffscreenMessage(message, sender, respond);
        if (handled !== true && !settled) {
          settled = true;
          resolve(undefined);
        }
      } catch (error) {
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    });
  }

  /**
   * Sends a message to the offscreen handlers.
   * @param {any} message
   * @returns {Promise<any>}
   */
  async function send(message) {
    if (isDocumentMode) {
      return getChrome().runtime.sendMessage(message);
    }
    const mod = await ensureInProcessModule();
    const api = getChrome();
    const sender = { id: api.runtime.id, url: api.runtime.getURL(inProcessSenderPath) };
    return dispatchInProcess(mod, structuredClone(message), sender);
  }

  /**
   * Sends a message only when the offscreen runtime may already be running. Document mode behaves
   * exactly like send. In-process mode resolves undefined without loading the module when it was
   * never loaded, since nothing can be running and loading would only start the runtime for nothing.
   * @param {any} message
   * @returns {Promise<any>}
   */
  async function sendIfAlive(message) {
    if (!isDocumentMode && !moduleLoaded) {
      return undefined;
    }
    return send(message);
  }

  /**
   * Tells whether the offscreen runtime currently exists.
   * @returns {Promise<boolean>}
   */
  async function isAlive() {
    if (isDocumentMode) {
      return (await getDocumentContexts()).length > 0;
    }
    return moduleLoaded;
  }

  /**
   * Closes the offscreen document (document mode only; nothing to close in-process).
   * @returns {Promise<void>}
   */
  async function close() {
    if (isDocumentMode) {
      await getChrome().offscreen.closeDocument();
    }
  }

  /**
   * Pings an extension API so the Firefox event page idle timer restarts.
   * @returns {void}
   */
  function pingKeepAlive() {
    const runtime = getChrome()?.runtime;
    if (!runtime || typeof runtime.getPlatformInfo !== 'function') {
      return;
    }
    try {
      const pending = runtime.getPlatformInfo();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // A failed ping only means the idle timer is not reset this tick.
    }
  }

  /**
   * Keeps the background event page alive until the returned release function is called.
   * @returns {() => void} Idempotent release function.
   */
  function holdKeepAlive() {
    if (isDocumentMode) {
      return () => {};
    }
    keepAliveHolds += 1;
    if (keepAliveHolds === 1) {
      keepAliveTimer = setIntervalFn(pingKeepAlive, keepAliveIntervalMs);
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      keepAliveHolds -= 1;
      if (keepAliveHolds === 0 && keepAliveTimer !== null) {
        clearIntervalFn(keepAliveTimer);
        keepAliveTimer = null;
      }
    };
  }

  /**
   * Listener answering offscreen-targeted runtime messages through the in-process handlers.
   * @param {any} message
   * @param {any} sender
   * @param {(response?: any) => void} sendResponse
   * @returns {boolean}
   */
  function bridgeListener(message, sender, sendResponse) {
    if (!message || message.target !== OFFSCREEN_MESSAGE_TARGET) {
      return false;
    }
    let responded = false;
    const respondOnce = (response) => {
      if (responded) {
        return;
      }
      responded = true;
      sendResponse(response);
    };
    ensureInProcessModule()
      .then(
        (mod) => {
          try {
            const handled = mod.dispatchOffscreenMessage(message, sender, respondOnce);
            if (handled !== true) {
              respondOnce(undefined);
            }
          } catch (error) {
            respondOnce({
              ok: false,
              error: error && error.message ? error.message : OFFSCREEN_UNAVAILABLE_ERROR
            });
          }
        },
        () => {
          respondOnce({ ok: false, error: OFFSCREEN_UNAVAILABLE_ERROR });
        }
      );
    return true;
  }

  /**
   * Routes offscreen-targeted messages from other extension pages to the in-process handlers.
   * No-op in document mode and on repeated calls.
   * @returns {void}
   */
  function registerBridgeListener() {
    if (isDocumentMode || bridgeRegistered) {
      return;
    }
    bridgeRegistered = true;
    getChrome().runtime.onMessage.addListener(bridgeListener);
  }

  return {
    mode,
    ensureReady,
    send,
    sendIfAlive,
    isAlive,
    close,
    holdKeepAlive,
    registerBridgeListener
  };
}
