const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const videoJs = readFileSync(require.resolve('../video.js'), 'utf8');

function loadVideo({ elementsAt = [] } = {}) {
  const listeners = new Map();
  let timers = [];
  class Element {
    constructor(tag, attrs = {}, rect = { left: 0, top: 0, width: 400, height: 300 }) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.rect = rect;
      this.parentElement = null;
      this.children = [];
      this.style = { cssText: '', left: '', top: '', opacity: '' };
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    contains(el) {
      let cur = el;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((part) => {
        if (part.startsWith('[')) {
          const [, k, v] = part.match(/^\[([\w-]+)="([^"]+)"\]/);
          return this.attrs[k] === v;
        }
        return this.tagName === part.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(tag) {
      for (const c of this.children) {
        if (c.matches(tag)) return c;
        const hit = c.querySelector(tag);
        if (hit) return hit;
      }
      return null;
    }
    getBoundingClientRect() { return this.rect; }
  }
  class HTMLVideoElement extends Element {
    constructor(rect) {
      super('video', {}, rect);
      this.paused = false;
      this.playbackRate = 1;
    }
  }

  const documentElement = new Element('html');
  documentElement.dataset = {};
  const document = {
    documentElement,
    createElement: (tag) => new Element(tag),
    elementsFromPoint: () => elementsAt,
  };

  runInNewContext(videoJs, {
    Element,
    HTMLVideoElement,
    document,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  });

  return {
    Element,
    HTMLVideoElement,
    elementsAt,
    hold(target) {
      timers = [];
      for (const fn of listeners.get('pointerdown') || []) {
        fn({ button: 0, pointerType: 'mouse', target, clientX: 100, clientY: 100 });
      }
      for (const fn of [...timers]) fn();
    },
  };
}

test('hold-for-2x works on rebuilt X full-size player overlays', () => {
  const ctx = loadVideo();
  const wrapper = new ctx.Element('div');
  const video = new ctx.HTMLVideoElement();
  const overlay = new ctx.Element('button');
  wrapper.appendChild(video);
  wrapper.appendChild(overlay);
  ctx.elementsAt.push(overlay, video);
  ctx.hold(overlay);
  assert.equal(video.playbackRate, 2);
});

test('hold-for-2x keeps classic X videoPlayer fallback while ignoring player controls', () => {
  const ctx = loadVideo();
  const player = new ctx.Element('div', { 'data-testid': 'videoPlayer' });
  const deep1 = new ctx.Element('div');
  const deep2 = new ctx.Element('div');
  const deep3 = new ctx.Element('div');
  const deep4 = new ctx.Element('div');
  const overlay = new ctx.Element('div');
  const btn = new ctx.Element('button');
  const video = new ctx.HTMLVideoElement();
  player.appendChild(video);
  player.appendChild(deep1);
  deep1.appendChild(deep2);
  deep2.appendChild(deep3);
  deep3.appendChild(deep4);
  deep4.appendChild(overlay);
  player.appendChild(btn);

  ctx.hold(btn);
  assert.equal(video.playbackRate, 1);

  ctx.hold(overlay);
  assert.equal(video.playbackRate, 2);
});
