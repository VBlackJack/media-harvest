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

import { DNR_CCSLD_PATTERN, DNR_SHARED_DOMAIN_SUFFIXES, LIMITS, STORAGE_KEYS } from '../config/constants.js';
import { isHttpUrl } from '../shared/media_classifier.js';

const DNR_BASE_PRIORITY = 1;
const MIN_LABELS_FOR_PARENT_DOMAIN = 3;
const IPV4_HOST_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

let dnrRuleCounter = 0;
let dnrPriorityCounter = 0;
let dnrCounterSeedPromise = null;
const downloadDnrRules = new Map();
const saverTabDnrRules = new Map();
const temporaryScopedDnrRules = new Set();

function hasSessionStorage() {
  return (
    typeof chrome !== 'undefined' &&
    chrome.storage &&
    chrome.storage.session &&
    typeof chrome.storage.session.get === 'function' &&
    typeof chrome.storage.session.set === 'function'
  );
}

function dnrDownloadKey(downloadId) {
  return `${STORAGE_KEYS.DNR_DOWNLOAD_PREFIX}${downloadId}`;
}

function dnrSaverTabKey(tabId) {
  return `${STORAGE_KEYS.DNR_SAVER_TAB_PREFIX}${tabId}`;
}

/**
 * Seeds the in-memory rule ID counter above any active session rules surviving SW suspension.
 * @returns {Promise<void>}
 */
async function ensureDnrCounterSeeded() {
  if (dnrCounterSeedPromise) {
    return dnrCounterSeedPromise;
  }
  dnrCounterSeedPromise = (async () => {
    if (
      typeof chrome === 'undefined' ||
      !chrome.declarativeNetRequest ||
      typeof chrome.declarativeNetRequest.getSessionRules !== 'function'
    ) {
      return;
    }
    try {
      const existing = await chrome.declarativeNetRequest.getSessionRules();
      if (!Array.isArray(existing)) {
        return;
      }
      let maxOffset = dnrRuleCounter;
      for (const rule of existing) {
        if (rule && typeof rule.priority === 'number') {
          dnrPriorityCounter = Math.max(dnrPriorityCounter, rule.priority - DNR_BASE_PRIORITY);
        }
        if (rule && typeof rule.id === 'number' && rule.id >= LIMITS.DNR_RULE_BASE_ID) {
          const offset = rule.id - LIMITS.DNR_RULE_BASE_ID;
          if (offset < LIMITS.DNR_MAX_RULE_OFFSET && offset > maxOffset) {
            maxOffset = offset;
          }
        }
      }
      dnrRuleCounter = maxOffset;
    } catch {
      // Ignore session rule lookup failures
    }
  })();
  return dnrCounterSeedPromise;
}

/**
 * Returns a DNR-safe hostname (no IPv6 literal) or an empty string.
 * @param {string} url
 * @returns {string}
 */
function safeHostname(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith('[') || host.includes(':') ? '' : host;
  } catch {
    return '';
  }
}

/**
 * Whether a domain is a shared/public suffix whose tenants must not share a DNR scope.
 * @param {string} domain
 * @returns {boolean}
 */
function isSharedDomainSuffix(domain) {
  if (DNR_CCSLD_PATTERN.test(domain)) {
    return true;
  }
  return DNR_SHARED_DOMAIN_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
}

/**
 * Resolves the host that identifies the extension's own requests as their initiator. It equals
 * runtime.id on Chrome but is the per-install moz-extension UUID on Firefox, so it is read from
 * the extension origin and only falls back to runtime.id when getURL is unavailable.
 * @returns {string} The initiator host, or an empty string when none can be determined.
 */
export function resolveExtensionInitiatorHost() {
  if (typeof chrome === 'undefined' || !chrome.runtime) {
    return '';
  }
  if (typeof chrome.runtime.getURL === 'function') {
    try {
      const host = new URL(chrome.runtime.getURL('')).hostname;
      if (host) {
        return host;
      }
    } catch {
      // Fall back to the runtime id below
    }
  }
  return chrome.runtime.id || '';
}

/**
 * Adds a URL's host and, unless exactHostOnly, (when it has enough labels, is not an IP address and
 * is not a shared suffix) its parent domain to a request-domain set.
 * @param {Set<string>} domains
 * @param {string} url
 * @param {boolean} [exactHostOnly=false]
 */
function addHostScope(domains, url, exactHostOnly = false) {
  const host = safeHostname(url);
  if (!host) {
    return;
  }
  domains.add(host);
  if (exactHostOnly) {
    return;
  }
  if (!IPV4_HOST_PATTERN.test(host)) {
    const labels = host.split('.');
    if (labels.length >= MIN_LABELS_FOR_PARENT_DOMAIN) {
      const parentDomain = labels.slice(1).join('.');
      if (!isSharedDomainSuffix(parentDomain)) {
        domains.add(parentDomain);
      }
    }
  }
}

/**
 * Builds the requestDomains scope for an extension-initiator rule: target host, its parent domain
 * (when the host has enough labels and is not an IP address), the referer host, and the hosts of
 * related URLs the same job fetches (variants, audio renditions, known segments). Related hosts
 * come after the mandatory ones and are bounded, so a hostile playlist cannot grow the rule.
 * @param {string} targetUrl
 * @param {string} refererUrl
 * @param {string[]} [relatedUrls=[]]
 * @returns {string[]}
 */
function buildRequestDomains(targetUrl, refererUrl, relatedUrls = []) {
  const domains = new Set();
  addHostScope(domains, targetUrl);
  const refererHost = safeHostname(refererUrl);
  if (refererHost) {
    domains.add(refererHost);
  }
  for (const relatedUrl of relatedUrls) {
    if (domains.size >= LIMITS.DNR_MAX_RULE_REQUEST_DOMAINS) {
      break;
    }
    if (typeof relatedUrl === 'string' && isHttpUrl(relatedUrl)) {
      // Exact host only: parents of segment CDNs would widen the Referer overlap between concurrent jobs.
      addHostScope(domains, relatedUrl, true);
    }
  }
  return [...domains].slice(0, LIMITS.DNR_MAX_RULE_REQUEST_DOMAINS);
}

/**
 * Adds a temporary session declarativeNetRequest rule injecting Referer and Origin headers.
 * @param {string} targetUrl
 * @param {string} refererUrl
 * @param {object} [options={}]
 * @param {boolean} [options.extensionInitiatorOnly=false]
 * @param {number[]} [options.tabIds]
 * @param {string[]} [options.relatedUrls] Other URLs of the same job (stream variants, audio, segments)
 *   whose hosts must receive the Referer too; only used for extension-initiator rules.
 * @returns {Promise<number | null>}
 */
export async function addTemporaryRefererRule(targetUrl, refererUrl, options = {}) {
  if (
    !refererUrl ||
    !isHttpUrl(targetUrl) ||
    !isHttpUrl(refererUrl) ||
    typeof chrome === 'undefined' ||
    !chrome.declarativeNetRequest ||
    typeof chrome.declarativeNetRequest.updateSessionRules !== 'function'
  ) {
    return null;
  }
  try {
    await ensureDnrCounterSeeded();
    const refererOrigin = new URL(refererUrl).origin;
    const extensionInitiatorOnly = Boolean(options && options.extensionInitiatorOnly);
    const initiatorHost = resolveExtensionInitiatorHost();
    const relatedUrls = Array.isArray(options && options.relatedUrls) ? options.relatedUrls : [];
    const validTabIds = Array.isArray(options && options.tabIds)
      ? options.tabIds.filter((id) => typeof id === 'number' && id >= 0)
      : [];
    const hasTabScope = validTabIds.length > 0;
    const requestDomains = extensionInitiatorOnly && initiatorHost && !hasTabScope
      ? buildRequestDomains(targetUrl, refererUrl, relatedUrls)
      : [];
    let condition;
    if (extensionInitiatorOnly && initiatorHost) {
      condition = {
        urlFilter: requestDomains.length > 0 || hasTabScope ? '*://*/*' : targetUrl,
        initiatorDomains: [initiatorHost],
        resourceTypes: ['xmlhttprequest', 'media', 'other']
      };
      if (requestDomains.length > 0) {
        condition.requestDomains = requestDomains;
      }
    } else {
      condition = {
        urlFilter: targetUrl,
        resourceTypes: ['xmlhttprequest', 'media', 'image', 'other']
      };
    }
    if (hasTabScope) {
      condition.tabIds = validTabIds;
    }
    dnrRuleCounter = (dnrRuleCounter + 1) % LIMITS.DNR_MAX_RULE_OFFSET;
    dnrPriorityCounter += 1;
    const ruleId = LIMITS.DNR_RULE_BASE_ID + dnrRuleCounter;
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id: ruleId,
        priority: DNR_BASE_PRIORITY + dnrPriorityCounter,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'Referer', operation: 'set', value: refererUrl },
            { header: 'Origin', operation: 'set', value: refererOrigin }
          ]
        },
        condition
      }],
      removeRuleIds: [ruleId]
    });
    return ruleId;
  } catch {
    return null;
  }
}

/**
 * Removes a temporary declarativeNetRequest session rule by ID.
 * @param {number | null} ruleId
 * @returns {Promise<void>}
 */
export async function removeTemporaryRefererRule(ruleId) {
  if (
    typeof ruleId !== 'number' ||
    typeof chrome === 'undefined' ||
    !chrome.declarativeNetRequest ||
    typeof chrome.declarativeNetRequest.updateSessionRules !== 'function'
  ) {
    return;
  }
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId]
  }).catch(() => {});
}

/**
 * Associates an active download ID with a temporary DNR rule ID across SW suspensions.
 * @param {number} downloadId
 * @param {number | null} ruleId
 */
export async function attachDownloadDnrRule(downloadId, ruleId) {
  if (typeof ruleId !== 'number') {
    return;
  }
  if (typeof downloadId === 'number') {
    downloadDnrRules.set(downloadId, ruleId);
    if (hasSessionStorage()) {
      await chrome.storage.session.set({ [dnrDownloadKey(downloadId)]: ruleId }).catch(() => {});
    }
  } else {
    await removeTemporaryRefererRule(ruleId);
  }
}

/**
 * Cleans up and removes any DNR rule attached to a completed or interrupted download.
 * @param {number} downloadId
 * @returns {Promise<void>}
 */
export async function detachDownloadDnrRule(downloadId) {
  let ruleId = downloadDnrRules.get(downloadId);
  downloadDnrRules.delete(downloadId);
  if (hasSessionStorage()) {
    const key = dnrDownloadKey(downloadId);
    if (typeof ruleId !== 'number') {
      const stored = await chrome.storage.session.get(key).catch(() => ({}));
      if (stored && typeof stored[key] === 'number') {
        ruleId = stored[key];
      }
    }
    if (typeof chrome.storage.session.remove === 'function') {
      await chrome.storage.session.remove(key).catch(() => {});
    }
  }
  if (typeof ruleId === 'number') {
    await removeTemporaryRefererRule(ruleId);
  }
}

/**
 * Persists a Stream Saver tab's DNR rule and job ID so top-level tab close cleans both up.
 * @param {number} tabId
 * @param {number | null} ruleId
 * @param {string} [jobId='']
 * @returns {Promise<void>}
 */
export async function attachSaverTabDnrRule(tabId, ruleId, jobId = '') {
  if (typeof tabId !== 'number' || tabId < 0) {
    if (typeof ruleId === 'number') {
      await removeTemporaryRefererRule(ruleId);
    }
    return;
  }
  const entry = {
    ruleId: typeof ruleId === 'number' ? ruleId : null,
    jobId: typeof jobId === 'string' ? jobId : ''
  };
  saverTabDnrRules.set(tabId, entry);
  if (hasSessionStorage()) {
    await chrome.storage.session.set({ [dnrSaverTabKey(tabId)]: entry }).catch(() => {});
  }
}

/**
 * Cleans up any DNR rule and session job record attached to a closed Stream Saver tab.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
export async function detachSaverTabDnrRule(tabId) {
  let entry = saverTabDnrRules.get(tabId) || null;
  saverTabDnrRules.delete(tabId);
  if (hasSessionStorage()) {
    const key = dnrSaverTabKey(tabId);
    if (!entry) {
      const stored = await chrome.storage.session.get(key).catch(() => ({}));
      if (stored && stored[key] && typeof stored[key] === 'object') {
        entry = stored[key];
      }
    }
    const keysToRemove = [key];
    if (entry && entry.jobId) {
      keysToRemove.push(`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${entry.jobId}`);
    }
    if (typeof chrome.storage.session.remove === 'function') {
      await chrome.storage.session.remove(keysToRemove).catch(() => {});
    }
  }
  if (entry && typeof entry.ruleId === 'number') {
    await removeTemporaryRefererRule(entry.ruleId);
  }
}

/**
 * Removes orphaned temporary session DNR rules left behind by prior SW crashes or suspensions.
 * @returns {Promise<void>}
 */
export async function pruneOrphanedSessionDnrRules() {
  if (
    typeof chrome === 'undefined' ||
    !chrome.declarativeNetRequest ||
    typeof chrome.declarativeNetRequest.getSessionRules !== 'function' ||
    typeof chrome.declarativeNetRequest.updateSessionRules !== 'function'
  ) {
    return;
  }
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    if (!Array.isArray(existing) || existing.length === 0) {
      return;
    }
    const activeRuleIds = new Set([...downloadDnrRules.values(), ...temporaryScopedDnrRules.values()]);
    for (const entry of saverTabDnrRules.values()) {
      if (entry && typeof entry.ruleId === 'number') {
        activeRuleIds.add(entry.ruleId);
      }
    }
    if (hasSessionStorage()) {
      const allSession = await chrome.storage.session.get(null).catch(() => ({}));
      for (const [k, v] of Object.entries(allSession || {})) {
        if (k.startsWith(STORAGE_KEYS.DNR_DOWNLOAD_PREFIX) && typeof v === 'number') {
          activeRuleIds.add(v);
        } else if (k.startsWith(STORAGE_KEYS.DNR_SAVER_TAB_PREFIX) && v && typeof v.ruleId === 'number') {
          activeRuleIds.add(v.ruleId);
        }
      }
    }
    const staleIds = existing
      .filter((r) => r && typeof r.id === 'number' && r.id >= LIMITS.DNR_RULE_BASE_ID && !activeRuleIds.has(r.id))
      .map((r) => r.id);
    if (staleIds.length > 0) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: staleIds });
    }
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Executes an async task under a temporary Referer/Origin DNR session rule when needed.
 * @template T
 * @param {string} targetUrl
 * @param {string} refererUrl
 * @param {() => Promise<T>} task
 * @param {object} [options={ extensionInitiatorOnly: true }]
 * @returns {Promise<T>}
 */
export async function withTemporaryRefererRule(targetUrl, refererUrl, task, options = { extensionInitiatorOnly: true }) {
  const ruleId = await addTemporaryRefererRule(targetUrl, refererUrl, options);
  if (typeof ruleId === 'number') {
    temporaryScopedDnrRules.add(ruleId);
  }
  try {
    return await task();
  } finally {
    if (typeof ruleId === 'number') {
      temporaryScopedDnrRules.delete(ruleId);
    }
    await removeTemporaryRefererRule(ruleId);
  }
}
