const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const cardJs = readFileSync(require.resolve('../card.js'), 'utf8');
const cardCss = readFileSync(require.resolve('../card.css'), 'utf8');

function splitTopLevel(selector, sep) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (const ch of selector) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '(') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === ')') {
      depth--;
      cur += ch;
    } else if (depth === 0 && ch === sep) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchesSimple(el, simple) {
  let rest = simple.trim();
  const tagMatch = rest.match(/^[a-zA-Z][\w-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([\w-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([\w-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([\w-]+)(?:([$^]?=)"([^"]*)"(?:\s+(i))?)?\]/);
      if (!m) throw new Error(`Unsupported selector token: ${rest}`);
      const [, attr, op, expected, ci] = m;
      const actual = el.getAttribute(attr);
      if (!op) {
        if (actual == null) return false;
      } else {
        if (actual == null) return false;
        const a = ci ? actual.toLowerCase() : actual;
        const b = ci ? expected.toLowerCase() : expected;
        if (op === '=' && a !== b) return false;
        if (op === '^=' && !a.startsWith(b)) return false;
        if (op === '$=' && !a.endsWith(b)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      throw new Error(`Unsupported selector syntax: ${simple}`);
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  return splitTopLevel(selector, ',').some((part) => matchesSimple(el, part));
}

function createDom({ hostname = 'x.com', fetchImpl, cssHidesNative = true } = {}) {
  const observers = [];
  const docListeners = new Map();
  const winListeners = new Map();

  function notifyObservers(target, addedNodes = [], removedNodes = []) {
    const record = { target, addedNodes, removedNodes };
    for (const obs of observers) {
      if (obs.root === document || obs.root === target || obs.root.contains?.(target)) {
        obs.callback([record], obs);
      }
    }
  }

  class Node {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === document) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class Element extends Node {
    constructor(tagName) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.attributes = new Map();
      this._listeners = new Map();
      const styleState = { cssText: '', display: '', transform: '', transition: '', overflow: '' };
      this.style = new Proxy(styleState, {
        set(target, prop, val) {
          target[prop] = val;
          if (prop === 'cssText') {
            const m = String(val).match(/(?:^|;)\s*display\s*:\s*([^;]+)/i);
            if (m) target.display = m[1].trim();
          }
          return true;
        },
      });
      this._html = '';
      this.offsetHeight = 180;
      this._rect = { left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 };
      this.dataset = new Proxy({}, {
        get: (_, key) => this.getAttribute(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`) ?? undefined,
        set: (_, key, val) => {
          this.setAttribute(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(val));
          return true;
        },
      });
      this.classList = {
        add: (...cls) => {
          const set = new Set((this.getAttribute('class') || '').split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.setAttribute('class', [...set].join(' '));
        },
        remove: (...cls) => {
          const set = new Set((this.getAttribute('class') || '').split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.setAttribute('class', [...set].join(' '));
        },
        contains: (c) => (this.getAttribute('class') || '').split(/\s+/).includes(c),
      };
    }

    get id() { return this.getAttribute('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get innerHTML() { return this._html; }
    set innerHTML(v) { this._html = String(v); }
    get childElementCount() { return this.children.length; }

    setAttribute(name, value) {
      this.attributes.set(name.toLowerCase(), String(value));
    }
    getAttribute(name) {
      const k = name.toLowerCase();
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(name) {
      return this.attributes.has(name.toLowerCase());
    }
    removeAttribute(name) {
      this.attributes.delete(name.toLowerCase());
    }

    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      if (this.isConnected) notifyObservers(this, [child], []);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx === -1) return child;
      this.children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      if (this.isConnected) notifyObservers(this, [], [child]);
      return child;
    }

    replaceChildren(...nodes) {
      const removed = [...this.children];
      for (const c of removed) {
        c.parentNode = null;
        c.parentElement = null;
      }
      this.children = [];
      for (const n of nodes) {
        if (n.parentNode) n.parentNode.removeChild(n);
        n.parentNode = this;
        n.parentElement = this;
        this.children.push(n);
      }
      if (this.isConnected) notifyObservers(this, nodes, removed);
    }

    matches(selector) {
      return matchesSelector(this, selector);
    }

    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    attachShadow() {
      const card = new Element('div');
      card.setAttribute('class', 'card');
      const shadow = {
        _innerHTML: '',
        get innerHTML() { return this._innerHTML; },
        set innerHTML(v) { this._innerHTML = v; },
        querySelector: (sel) => (sel === '.card' ? card : null),
        addEventListener: () => {},
      };
      this.shadowRoot = shadow;
      this._cardEl = card;
      return shadow;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    getBoundingClientRect() {
      return this._rect;
    }

    animate() {
      return { cancel() {}, onfinish: null };
    }
  }

  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.root = null;
    }
    observe(root) {
      this.root = root;
      observers.push(this);
    }
    disconnect() {
      const idx = observers.indexOf(this);
      if (idx !== -1) observers.splice(idx, 1);
    }
  }

  const documentElement = new Element('html');
  const body = new Element('body');
  const document = {
    nodeType: 9,
    documentElement,
    body,
    cookie: 'ct0=test-csrf-token',
    createElement: (tag) => new Element(tag),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: () => {},
  };
  documentElement.parentNode = document;
  documentElement.appendChild(body);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    for (const c of children) node.appendChild(c);
    return node;
  }

  function isCssHiddenByCardCss(node) {
    if (!cssHidesNative || node._forceVisible) return false;
    if (documentElement.dataset.hovercraft === 'off') return false;
    const isProtected = (n) =>
      n.matches('[role="menu"], [role="menuitem"], [role="dialog"], [aria-modal="true"]') ||
      !!n.querySelector('[role="menu"], [role="menuitem"], [role="dialog"], [aria-modal="true"]');
    if (isProtected(node)) return false;
    if (node.hasAttribute('data-hovercraft-native')) return true;
    if (node.matches('[data-testid="HoverCard"], [data-testid="hoverCardParent"]')) return true;
    if (node.parentElement?.hasAttribute('data-base-ui-portal')) {
      const hasFollowing = !!node.querySelector('a[href$="/following" i]');
      const hasFollowers = !!node.querySelector('a[href$="/followers" i], a[href$="/verified_followers" i]');
      if (hasFollowing && hasFollowers) return true;
    }
    return false;
  }

  function getComputedStyle(node) {
    if (node === body) return { backgroundColor: 'rgb(255, 255, 255)' };
    if (node.style.display === 'none' || isCssHiddenByCardCss(node)) {
      return { display: 'none', visibility: 'visible', opacity: '1' };
    }
    return { display: 'block', visibility: 'visible', opacity: '1' };
  }

  let nextTimerId = 1;
  const timers = new Map();
  let now = 1000;
  function setTimeoutMock(fn, ms = 0) {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + ms });
    return id;
  }
  function clearTimeoutMock(id) {
    timers.delete(id);
  }
  function advanceTimers(ms) {
    now += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
  }

  class XMLHttpRequest {
    open() {}
    setRequestHeader() {}
    addEventListener() {}
  }

  const fetchCalls = [];
  const defaultFetch = async (input, init) => {
    fetchCalls.push({ input, init });
    if (fetchImpl) return fetchImpl(input, init);
    return { ok: false, json: async () => null, text: async () => '', clone() { return this; } };
  };

  const sandbox = {
    document,
    Node,
    Element,
    MutationObserver,
    XMLHttpRequest,
    Headers,
    Request,
    URL,
    fetch: defaultFetch,
    location: { hostname, origin: `https://${hostname}`, href: `https://${hostname}/home` },
    getComputedStyle,
    performance: { now: () => now },
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    queueMicrotask,
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    history: { pushState() {} },
    dispatchEvent() {},
    PopStateEvent: class PopStateEvent {},
    Event,
    Intl,
    console,
  };
  sandbox.window = sandbox;

  runInNewContext(cardJs, sandbox);

  const host = documentElement.children.find((c) => c !== body);
  assert.ok(host, 'Hovercraft should mount its Shadow DOM host on documentElement');

  function hover(target) {
    for (const fn of docListeners.get('mouseover') || []) {
      fn({ target, clientX: 120, clientY: 110 });
    }
  }

  return {
    sandbox,
    document,
    documentElement,
    body,
    host,
    cardEl: host._cardEl,
    el,
    hover,
    advanceTimers,
    fetchCalls,
  };
}

function makeNativeProfileCard(el, handle = 'SaketAnandDotMe') {
  return el('div', { class: 'base-ui-positioner' }, [
    el('div', { class: 'base-ui-popup' }, [
      el('a', { href: `/${handle}` }),
      el('a', { href: `/${handle}/following` }),
      el('a', { href: `/${handle.toLowerCase()}/followers` }),
      el('button', {}, []),
    ]),
  ]);
}

function makeRelayEnv(initialUsers = {}) {
  const records = new Map();
  for (const [id, user] of Object.entries(initialUsers)) {
    records.set(`client:${id}:core`, user.core);
    const rec = { __id: id, __typename: 'User', ...user, core: { __ref: `client:${id}:core` } };
    records.set(id, rec);
  }
  const source = {
    get: (id) => records.get(id),
    getRecordIDs: () => [...records.keys()],
  };
  const store = {
    getSource: () => source,
    notify() {},
  };
  return {
    records,
    store,
    env: { getStore: () => store },
    putUser(id, user) {
      records.set(`client:${id}:core`, user.core);
      records.set(id, { __id: id, __typename: 'User', ...user, core: { __ref: `client:${id}:core` } });
      store.notify();
    },
  };
}

test('card.css gates all suppression rules on hovercraft toggle and protects menus/dialogs', () => {
  assert.match(cardCss, /html:not\(\[data-hovercraft="off"\]\)\s+\[data-testid="HoverCard"\]/);
  assert.match(cardCss, /html:not\(\[data-hovercraft="off"\]\)\s+\[data-base-ui-portal\]\s*>\s*:has\(a\[href\$="\/following" i\]\):has\(a\[href\$="\/followers" i\], a\[href\$="\/verified_followers" i\]\)/);
  assert.match(cardCss, /html:not\(\[data-hovercraft="off"\]\)\s+\[data-hovercraft-native\]/);
  assert.match(cardCss, /\[role="menu"\]/);
  assert.match(cardCss, /\[role="menuitem"\]/);
  assert.match(cardCss, /\[role="dialog"\]/);
  assert.match(cardCss, /\[aria-modal="true"\]/);
});

test('tags rebuilt X Base UI profile hover cards and leaves tooltips, menus and dialogs untouched', () => {
  const { body, el } = createDom();

  const profilePopup = makeNativeProfileCard(el, 'SaketAnandDotMe');
  const tooltipPopup = el('div', { role: 'tooltip' });
  const menuPopup = el('div', {}, [el('div', { role: 'menu' }, [el('div', { role: 'menuitem' })])]);
  const dialogPopup = el('div', { role: 'dialog', 'aria-modal': 'true' }, [
    el('a', { href: '/alice/following' }),
    el('a', { href: '/alice/followers' }),
  ]);

  const portal = el('div', { 'data-base-ui-portal': '' }, [
    profilePopup,
    tooltipPopup,
    menuPopup,
    dialogPopup,
  ]);
  body.appendChild(portal);

  assert.equal(profilePopup.hasAttribute('data-hovercraft-native'), true);
  assert.equal(tooltipPopup.hasAttribute('data-hovercraft-native'), false);
  assert.equal(menuPopup.hasAttribute('data-hovercraft-native'), false);
  assert.equal(dialogPopup.hasAttribute('data-hovercraft-native'), false);

  // If Base UI reuses the popup node for a menu later, remove the stale native tag.
  profilePopup.replaceChildren(el('div', { role: 'menu' }, [el('div', { role: 'menuitem' })]));
  assert.equal(profilePopup.hasAttribute('data-hovercraft-native'), false);
});

test('tags rebuilt X Base UI hover card during skeleton loading via React fiber owner', () => {
  const { body, el } = createDom();

  const loadingPopup = el('div', { class: 'skeleton-popup' });
  loadingPopup.__reactFiber$test = {
    memoizedProps: {},
    return: {
      memoizedProps: { screenName: 'SaketAnandDotMe', canHover: true },
      return: null,
    },
  };

  const portal = el('div', { 'data-base-ui-portal': '' }, [loadingPopup]);
  body.appendChild(portal);

  assert.equal(loadingPopup.hasAttribute('data-hovercraft-native'), true);
});

test('tags classic X HoverCard and #layers popovers while preserving menus, dialogs and DM drawer', () => {
  const { body, el } = createDom();

  const classicCard = el('div', { 'data-testid': 'HoverCard' }, [
    el('a', { href: '/alice/following' }),
    el('a', { href: '/alice/followers' }),
  ]);
  const accountMenu = el('div', { 'data-testid': 'HoverCard' }, [
    el('div', { role: 'menu' }, [el('div', { role: 'menuitem' })]),
  ]);
  const untaggedLayerCard = el('div', {}, [
    el('a', { href: '/bob/following' }),
    el('a', { href: '/bob/verified_followers' }),
  ]);
  const likesDialog = el('div', { role: 'dialog' }, [
    el('a', { href: '/carol/following' }),
    el('a', { href: '/carol/followers' }),
  ]);
  const dmDrawer = el('div', {}, [
    el('div', { 'data-testid': 'DMDrawer' }, [
      el('a', { href: '/dave/following' }),
      el('a', { href: '/dave/followers' }),
    ]),
  ]);

  const layers = el('div', { id: 'layers' }, [
    classicCard,
    accountMenu,
    untaggedLayerCard,
    likesDialog,
    dmDrawer,
  ]);
  body.appendChild(layers);

  assert.equal(classicCard.hasAttribute('data-hovercraft-native'), true);
  assert.equal(accountMenu.hasAttribute('data-hovercraft-native'), false);
  assert.equal(untaggedLayerCard.hasAttribute('data-hovercraft-native'), true);
  assert.equal(likesDialog.hasAttribute('data-hovercraft-native'), false);
  assert.equal(dmDrawer.hasAttribute('data-hovercraft-native'), false);
});

test('never triggers Hovercraft on links inside native hover cards, portal popovers or sidebars', () => {
  const { body, host, el, hover, advanceTimers } = createDom();

  const portalLink = el('a', { href: '/SaketAnandDotMe' });
  const portal = el('div', { 'data-base-ui-portal': '' }, [
    el('div', { class: 'popover' }, [portalLink]),
  ]);

  const classicHoverLink = el('a', { href: '/alice' });
  const classicLayer = el('div', { id: 'layers' }, [
    el('div', { 'data-testid': 'HoverCard' }, [classicHoverLink]),
  ]);

  const newSidebarLink = el('a', { href: '/myhandle' });
  const newSidebar = el('nav', {}, [
    el('a', { href: '/home' }),
    newSidebarLink,
  ]);

  const classicSidebarLink = el('a', { href: '/myhandle' });
  const classicSidebar = el('header', { role: 'banner' }, [classicSidebarLink]);

  body.appendChild(portal);
  body.appendChild(classicLayer);
  body.appendChild(newSidebar);
  body.appendChild(classicSidebar);

  for (const link of [portalLink, classicHoverLink, newSidebarLink, classicSidebarLink]) {
    hover(link);
    advanceTimers(200);
    assert.equal(host.style.display, 'none');
  }
});

test('still triggers Hovercraft inside Likes modal dialog, but refuses to stack on a visible native card', () => {
  const { body, host, el, hover, advanceTimers } = createDom();
  const relay = makeRelayEnv({
    '42': {
      rest_id: '42',
      core: { screen_name: 'alice', name: 'Alice' },
      avatar: { image_url: 'https://pbs.twimg.com/a_normal.jpg' },
      profile_bio: { description: 'Builder' },
      relationship_counts: { followers: 100, following: 50 },
      relationship_perspectives: { followed_by: true },
    },
  });

  const modalLink = el('a', { href: '/alice' });
  modalLink.__reactFiber$test = { memoizedProps: { value: { environment: relay.env } }, return: null };
  const likesDialog = el('div', { role: 'dialog' }, [modalLink]);
  const portal = el('div', { 'data-base-ui-portal': '' }, [likesDialog]);
  body.appendChild(portal);

  // Normal case: modal dialog inside portal allows Hovercraft.
  hover(modalLink);
  advanceTimers(200);
  assert.equal(host.style.display, 'block');

  // If a native hover card is somehow STILL visible on screen, Hovercraft must not stack on top.
  const stuckNativeCard = makeNativeProfileCard(el, 'SaketAnandDotMe');
  stuckNativeCard._forceVisible = true;
  portal.appendChild(stuckNativeCard);
  assert.equal(host.style.display, 'none');

  hover(modalLink);
  advanceTimers(200);
  assert.equal(host.style.display, 'none');
});

test('loads profile data from rebuilt X Relay store and replays userHoverCardBodyQuery for unloaded users', async () => {
  const saketGqlUser = {
    rest_id: '9001',
    core: { screen_name: 'SaketAnandDotMe', name: 'Saket Anand' },
    avatar: { image_url: 'https://pbs.twimg.com/saket_normal.jpg' },
    profile_bio: {
      description: 'Just another human doing human things. https://t.co/abc',
      entities: { description: { urls: [{ url: 'https://t.co/abc', display_url: 'saketanand.me', expanded_url: 'https://saketanand.me' }] } },
    },
    relationship_counts: { followers: 376, following: 155 },
    relationship_perspectives: { followed_by: true, following: false },
  };

  let replayedUrl = null;
  let initialQueryDone = false;
  const { sandbox, body, host, cardEl, el, hover, advanceTimers } = createDom({
    fetchImpl: async (input) => {
      const raw = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      const url = new URL(raw);
      if (url.pathname.endsWith('/userHoverCardBodyQuery')) {
        if (initialQueryDone) replayedUrl = url;
        return {
          ok: true,
          clone() { return this; },
          text: async () => '',
          json: async () => ({ data: { user_result_by_screen_name: { result: saketGqlUser } } }),
        };
      }
      if (url.pathname === '/1.1/friends/following/list.json') {
        return {
          ok: true,
          clone() { return this; },
          text: async () => JSON.stringify({
            total_count: 1,
            users: [{ name: 'Neil', profile_image_url_https: 'https://pbs.twimg.com/neil.jpg' }],
          }),
          json: async () => ({}),
        };
      }
      return { ok: false, clone() { return this; }, text: async () => '', json: async () => null };
    },
  });

  // Simulate X's own earlier GraphQL + followed-by fetch on api.x.com.
  await sandbox.fetch(
    'https://api.x.com/graphql/abc123/userHoverCardBodyQuery?variables=' + encodeURIComponent(JSON.stringify({ screenName: 'otheruser' })),
    { headers: { authorization: 'Bearer test-token' } },
  );
  initialQueryDone = true;
  await sandbox.fetch(
    'https://api.x.com/1.1/friends/following/list.json?screen_name=SaketAnandDotMe',
    { headers: { authorization: 'Bearer test-token' } },
  );

  // Set rebuilt X light theme attribute.
  sandbox.document.documentElement.dataset.theme = 'light';

  const relay = makeRelayEnv({});
  const link = el('a', { href: '/SaketAnandDotMe' });
  link.__reactFiber$test = { memoizedProps: { value: { environment: relay.env } }, return: null };
  body.appendChild(link);

  hover(link);
  advanceTimers(200);
  await new Promise((r) => setImmediate(r));

  assert.equal(host.style.display, 'block');
  assert.equal(host.getAttribute('theme'), 'light');
  assert.ok(replayedUrl, 'should replay userHoverCardBodyQuery');
  assert.equal(JSON.parse(replayedUrl.searchParams.get('variables')).screenName, 'saketananddotme');
  assert.match(cardEl.innerHTML, /Saket Anand/);
  assert.match(cardEl.innerHTML, /376/);
  assert.match(cardEl.innerHTML, /155/);
  assert.match(cardEl.innerHTML, /Follows you/);
  assert.match(cardEl.innerHTML, /saketanand\.me/);
  assert.match(cardEl.innerHTML, /Followed by Neil/);
  assert.doesNotMatch(cardEl.innerHTML, /sk-stats/);
});

test('resolves a loading card when Relay store notifies with newly loaded user data', async () => {
  const { body, host, cardEl, el, hover, advanceTimers } = createDom();
  const relay = makeRelayEnv({});
  const link = el('a', { href: '/bob' });
  link.__reactFiber$test = { memoizedProps: { value: { environment: relay.env } }, return: null };
  body.appendChild(link);

  hover(link);
  advanceTimers(200);
  assert.equal(host.style.display, 'block');
  assert.match(cardEl.innerHTML, /sk-stats/);

  relay.putUser('77', {
    rest_id: '77',
    core: { screen_name: 'bob', name: 'Bob Builder' },
    avatar: { image_url: 'https://pbs.twimg.com/bob_normal.jpg' },
    profile_bio: { description: 'Ships fixes' },
    relationship_counts: { followers: 512, following: 88 },
    relationship_perspectives: { following: true },
  });
  await new Promise((r) => setImmediate(r));

  assert.match(cardEl.innerHTML, /Bob Builder/);
  assert.match(cardEl.innerHTML, /512/);
  assert.match(cardEl.innerHTML, /Following/);
  assert.doesNotMatch(cardEl.innerHTML, /sk-stats/);
});

test('preserves classic X Redux store and REST fallback', async () => {
  let restUrl = null;
  const { body, host, cardEl, el, hover, advanceTimers } = createDom({
    fetchImpl: async (input) => {
      const raw = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      restUrl = raw;
      return {
        ok: true,
        clone() { return this; },
        text: async () => '',
        json: async () => ({
          id_str: '555',
          screen_name: 'classicuser',
          name: 'Classic User',
          profile_image_url_https: 'https://pbs.twimg.com/c_normal.jpg',
          description: 'Still on classic X',
          followers_count: 1200,
          friends_count: 300,
          followed_by: true,
        }),
      };
    },
  });

  const reduxStore = {
    getState: () => ({ entities: { users: { entities: {} } } }),
    subscribe: () => () => {},
  };
  const link = el('a', { href: '/classicuser' });
  link.__reactFiber$test = { memoizedProps: { store: reduxStore }, return: null };
  body.appendChild(link);

  hover(link);
  advanceTimers(200);
  await new Promise((r) => setImmediate(r));

  assert.equal(host.style.display, 'block');
  assert.equal(restUrl, '/i/api/1.1/users/show.json?screen_name=classicuser');
  assert.match(cardEl.innerHTML, /Classic User/);
  assert.match(cardEl.innerHTML, /1,200/);
  assert.match(cardEl.innerHTML, /Follows you/);
});
