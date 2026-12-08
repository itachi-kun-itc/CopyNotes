"use strict";
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// A small DOM adapter runs the real app's event handlers without a browser or dependencies.
class Element {
  constructor(tag = 'div', className = '') {
    Object.assign(this, { tagName: tag, className, children: [], dataset: {}, style: {}, attributes: {}, listeners: {}, value: '', files: [], scrollTop: 0 });
    this.style.setProperty = (name, value) => { this.style[name] = value; };
    this.style.removeProperty = name => { delete this.style[name]; };
    this.classList = { contains: name => this.className.split(' ').includes(name),
      add: name => { if (!this.classList.contains(name)) this.className += ' ' + name; },
      remove: name => { this.className = this.className.split(' ').filter(item => item !== name).join(' '); },
      toggle: (name, enabled) => { enabled ? this.classList.add(name) : this.classList.remove(name); } };
  }
  addEventListener(type, callback, options) { (this.listeners[type] ||= []).push({ callback, capture: Boolean(options === true || options?.capture) }); }
  dispatchEvent(event) {
    event.target = this; event.preventDefault = () => { event.defaultPrevented = true; };
    event.stopImmediatePropagation = () => { event.stopped = true; };
    const nodes = []; for (let node = this; node; node = node.parentElement) nodes.push(node);
    for (const capture of [true, false]) for (const node of capture ? [...nodes].reverse() : nodes) {
      for (const listener of node.listeners[event.type] || []) {
        if (listener.capture === capture) listener.callback(event);
        if (event.stopped) return false;
      }
    }
    return !event.defaultPrevented;
  }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; node.ownerDocument = this.ownerDocument; this.children.push(node); } }
  insertBefore(node, before) { node.remove(); node.parentElement = this; node.ownerDocument = this.ownerDocument; this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node); }
  get nextElementSibling() { const siblings = this.parentElement?.children || []; return siblings[siblings.indexOf(this) + 1] || null; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); this.parentElement = null; }
  replaceChildren(...nodes) { this.children.forEach(node => { node.parentElement = null; }); this.children = []; this.append(...nodes); }
  matches(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    if (selector === 'a[href]') return this.tagName === 'a' && 'href' in this.attributes;
    if (selector === '[tabindex]') return 'tabindex' in this.attributes;
    if (selector.includes(':not(')) return this.matches(selector.split(':')[0]) && !this.classList.contains('is-removing');
    return selector.startsWith('.') ? this.classList.contains(selector.slice(1)) : selector.startsWith('#') ? this.id === selector.slice(1) : this.tagName === selector;
  }
  querySelectorAll(selector) { return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  pause() {}
  load() {}
  getClientRects() { return []; }
  getAnimations() { return []; }
  show() { this.open = true; (this.attributes.autofocus !== undefined ? this : this.querySelector('button') || this).focus(); }
  showModal() { throw new Error('Native modal compositor must not be used'); }
  close() { const wasOpen = this.open; this.open = false; if (wasOpen) this.dispatchEvent({ type: 'close' }); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 360, bottom: 300 }; }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  get isConnected() { return this.connected || Boolean(this.parentElement?.isConnected); }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }); }
}

function boot({ clipboard = true, formats = ['image/png', 'text/plain'], indexedDB, authenticated = false, savedDisk,
  origin = 'http://localhost', sessionDisk = new Map(), apiFetch, config, layout = { top: '32px', inset: '0px' } } = {}) {
  const document = new Element('document'); document.connected = true; document.ownerDocument = document;
  document.visibilityState = 'hidden'; document.baseURI = origin + '/'; document.body = document; document.documentElement = document;
  document.createElement = tag => { const element = new Element(tag); element.ownerDocument = document; return element; };
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const nodes = new Map();
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const element = document.createElement(match[1]); element.id = match[2]; nodes.set('#' + element.id, element); document.append(element);
    if (/\bautofocus(?:\s|=|>)/.test(match[0])) element.setAttribute('autofocus', '');
  }
  for (const name of ['notes', 'notes-scroll', 'workspace-tabs', 'system-bar-background']) { const element = document.createElement('div'); element.className = name; nodes.set('.' + name, element); document.append(element); }
  document.querySelector = selector => nodes.get(selector) || null;
  nodes.get('#noteTemplate').content = { firstElementChild: { cloneNode() {
    const row = document.createElement('div'); row.className = 'note-row';
    for (const [tag, className] of [['pre', 'note-highlight'], ['textarea', 'note-input'], ['button', 'reorder-handle'], ['button', 'copy-button'], ['button', 'download-button'], ['div', 'note-images'], ['span', 'image-count'], ['button', 'attach-image'], ['input', 'image-input']]) {
      const child = document.createElement(tag); child.className = className; row.append(child);
    }
    return row;
  } } };
  const disk = savedDisk || new Map(), downloads = [], copiedImages = [], requests = [], frames = [];
  let selectTab, runAutoSync;
  const context = vm.createContext({ document, window: new Element('window'), crypto, URL, Blob, atob, btoa, Uint8Array, TextEncoder,
    navigator: { onLine: true, clipboard: clipboard ? { write: async () => {}, writeText: async () => {} } : undefined }, location: { origin },
    ClipboardItem: class { constructor(data) { this.data = data; } static supports(type) { return formats.includes(type); } },
    indexedDB,
    localStorage: { get length() { return disk.size; }, key: index => [...disk.keys()][index], getItem: key => disk.get(key) ?? null, setItem: (key, value) => disk.set(key, value) },
    sessionStorage: { getItem: key => sessionDisk.get(key) ?? null, setItem: (key, value) => sessionDisk.set(key, value), removeItem: key => sessionDisk.delete(key) },
    setTimeout: (callback, delay) => { if (!delay) queueMicrotask(callback); return 1; }, clearTimeout() {}, requestAnimationFrame: callback => { frames.push(callback); return frames.length; }, cancelAnimationFrame() {},
    getComputedStyle: element => ({
      paddingTop: document.style['--overlay-notes-top'] ?? layout.top,
      height: document.style['--overlay-inset-top'] ?? Math.max(16, parseFloat(layout.inset)) + 'px',
    }),
    AbortController, fetch: async (url, options) => { requests.push({ url, options });
      if (apiFetch) return apiFetch(url, options);
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => String(url).endsWith('/notes') ? { notes: [] } : { authenticated, roomId: authenticated ? 'room' : null } }; },
    CopyNotesTouch: { attach: () => ({ cancel() {}, active: false }) },
    CopyNotesAutoSync: { create: options => { runAutoSync = options.run; return { changed() {}, refresh() {}, pause() {} }; } },
    CopyNotesTabs: { attach: (element, options) => { selectTab = options.onChange; return { sync() {} }; } },
    CopyNotesSyntax: { detect: () => null, tokenize: () => [] },
    CopyNotesLinks: { find: () => [], render: () => document.createElement('span') },
    CopyNotesLimits: { attach() {} }, CopyNotesEditor: { attach(input, options) { input.editorOptions = options; } },
  });
  for (const file of ['app-config.js', 'theme.js', 'note-images.js', 'note-videos.js', 'attachment-storage.js', 'image-transfer.js', 'sharing.js', 'device-storage.js', 'reorder-notes.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  if (config) context.CopyNotesConfig = config;
  context.CopyNotesImages = { ...context.CopyNotesImages, prepare: async file => file.src, copy: async (text, sources) => copiedImages.push([...sources]), download: async sources => downloads.push([...sources]) };
  const ready = vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), context);
  const list = nodes.get('#noteList');
  return { ready, tab: index => selectTab(index), runAutoSync: () => runAutoSync(), row: () => list.children[0], add: () => nodes.get('#addNote').click(), list, disk, sessionDisk, downloads, copiedImages, context, requests,
    flushFrames: (time = 0) => { for (const callback of frames.splice(0)) callback(time); } };
}

const photo = { type: 'image/png', src: 'data:image/png;base64,aGVsbG8=' };
function paste(row, files) { row.querySelector('textarea').dispatchEvent({ type: 'paste', clipboardData: { files } }); }

async function reorderFixture() {
  const app = boot(); await settled(app);
  for (let index = 0; index < 3; index++) {
    if (index) app.add();
    const input = app.list.children[index].querySelector('textarea');
    input.value = ['first', 'second', 'third'][index]; input.dispatchEvent({ type: 'input' });
  }
  app.context.document.visibilityState = 'visible';
  for (const row of app.list.children) row.getBoundingClientRect = () => {
    const top = 60 + app.list.children.indexOf(row) * 120;
    return { left: 10, width: 320, height: 100, top, bottom: top + 100 };
  };
  return app;
}
const noteTexts = app => Array.from(app.list.children, row => row.querySelector('textarea').value);

test('mouse, touch and pen reorder only from the edge handle and persist after reload', async () => {
  for (const pointerType of ['mouse', 'touch', 'pen']) {
    const app = await reorderFixture();
    const row = app.row(), handle = row.querySelector('.reorder-handle');
    const document = app.context.document;
    handle.dispatchEvent({ type: 'pointerdown', button: 0, isPrimary: true, pointerId: 1, pointerType, clientX: 300, clientY: 62 });
    document.dispatchEvent({ type: 'pointermove', cancelable: true, pointerId: 1, clientX: 300, clientY: 410 });
    assert.equal(row.classList.contains('is-reordering'), true);
    assert.deepEqual(noteTexts(app), ['first', 'second', 'third'], 'the destination is a preview until release');
    document.dispatchEvent({ type: 'pointerup', pointerId: 1, clientY: 410 });
    assert.deepEqual(noteTexts(app), ['second', 'third', 'first']);
    assert.equal(row.classList.contains('is-reordering'), false);
    assert.equal(app.context.document.activeElement, handle);
    const reloaded = boot({ savedDisk: app.disk }); await settled(reloaded);
    assert.deepEqual(noteTexts(reloaded), ['second', 'third', 'first']);
    const input = app.row().querySelector('textarea'); input.value += ' edited'; input.dispatchEvent({ type: 'input' });
    assert.deepEqual(noteTexts(app), ['second edited', 'third', 'first'], 'typing preserves manual order');
    assert.equal(app.requests.some(request => request.options.method === 'POST'), false, 'device order stays local');
  }
});

test('drag cancellation, secondary pointers and ordinary editing leave note order intact', async () => {
  for (const ending of ['pointercancel', 'Escape', 'second-pointer', 'blur']) {
    const app = await reorderFixture(), document = app.context.document;
    const handle = app.row().querySelector('.reorder-handle');
    handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 300, clientY: 62 });
    document.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 300, clientY: 410 });
    if (ending === 'Escape') document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    else if (ending === 'second-pointer') document.dispatchEvent({ type: 'pointerdown', pointerId: 2 });
    else if (ending === 'blur') app.context.window.dispatchEvent({ type: 'blur' });
    else document.dispatchEvent({ type: ending, pointerId: 1 });
    document.dispatchEvent({ type: 'pointerup', pointerId: 1, clientY: 410 });
    assert.deepEqual(noteTexts(app), ['first', 'second', 'third']);
    assert.equal(app.row().classList.contains('is-reordering'), false);
  }
  const app = await reorderFixture(), document = app.context.document;
  app.row().querySelector('textarea').dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientY: 62 });
  document.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 300, clientY: 410 });
  document.dispatchEvent({ type: 'pointerup', pointerId: 1, clientY: 410 });
  assert.deepEqual(noteTexts(app), ['first', 'second', 'third']);
});

test('edge dragging scrolls the note viewport and keyboard reordering retains focus and labels', async () => {
  const app = await reorderFixture(), document = app.context.document;
  const scroller = document.querySelector('.notes-scroll');
  scroller.getBoundingClientRect = () => ({ top: 50, bottom: 350, height: 300 });
  app.flushFrames();
  const handle = app.row().querySelector('.reorder-handle');
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 300, clientY: 62 });
  document.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 300, clientY: 348 });
  app.flushFrames(0); app.flushFrames(16);
  assert.ok(scroller.scrollTop > 0);
  document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  handle.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.deepEqual(noteTexts(app), ['second', 'first', 'third']);
  assert.equal(document.activeElement, handle);
  assert.match(handle.attributes['aria-label'], /メモ 2/);
  handle.dispatchEvent({ type: 'keydown', key: 'End' });
  assert.deepEqual(noteTexts(app), ['second', 'third', 'first']);
  handle.dispatchEvent({ type: 'keydown', key: 'Home' });
  assert.deepEqual(noteTexts(app), ['first', 'second', 'third']);
});

// Model layout's scroll-range clamping when an auto-sized textarea temporarily
// collapses to one row. The DOM adapter otherwise has no layout engine.
function textareaLayout(app, viewportHeight) {
  const scroller = app.context.document.querySelector('.notes-scroll');
  const inputs = app.list.children.map(row => row.querySelector('textarea'));
  let scrollTop = 0;
  const maxScroll = () => Math.max(0, inputs.reduce((total, input) => total + (parseFloat(input.style.height) || 42) + 64, 0)
    + (inputs.length - 1) * 12 - viewportHeight);
  const clamp = () => { scrollTop = Math.min(scrollTop, maxScroll()); };
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: value => { scrollTop = Math.max(0, value); clamp(); },
  });
  for (const input of inputs) {
    let height = input.style.height;
    Object.defineProperty(input.style, 'height', {
      get: () => height,
      set: value => { height = value; clamp(); },
    });
    input.getClientRects = () => [{}];
    Object.defineProperty(input, 'scrollHeight', { get: () => { clamp(); return input.value.split('\n').length * 26 + 16; } });
  }
  return { inputs, scroller, maxScroll };
}

test('typing and newlines in the second overflowing note preserve the list scroll position', async () => {
  const app = boot(); await app.ready; app.add(); app.flushFrames();
  const { inputs, scroller, maxScroll } = textareaLayout(app, 500);
  for (const [index, input] of inputs.entries()) {
    input.value = Array(index ? 12 : 8).fill('メモ').join('\n');
    input.dispatchEvent({ type: 'input' });
  }
  const input = inputs[1]; input.focus();
  scroller.scrollTop = maxScroll();
  const previousTop = scroller.scrollTop;
  assert.ok(previousTop > 0, 'the notes have begun scrolling');
  for (const text of ['a', 'あ', '\n', '続き', '\n']) {
    input.value += text;
    input.dispatchEvent({ type: 'input' });
    assert.equal(scroller.scrollTop, previousTop, 'resizing must not jump upwards');
  }
  app.flushFrames();
  assert.equal(scroller.scrollTop, previousTop, 'deferred resizing also preserves the viewport');

  // A genuinely shorter note must still shrink and clamp to the new scroll range.
  input.value = '短いメモ'; input.dispatchEvent({ type: 'input' });
  assert.equal(input.style.height, '43px');
  assert.equal(scroller.scrollTop, maxScroll());
  assert.equal(maxScroll(), 0);
});

test('app refuses images in text notes and limits images to one across overlapping paste events', async () => {
  const app = boot(); const textRow = app.row(), text = textRow.querySelector('textarea');
  text.value = 'keep my text'; text.dispatchEvent({ type: 'input' });
  assert.equal(textRow.querySelector('.attach-image').disabled, true); paste(textRow, [photo]);
  assert.equal(text.value, 'keep my text'); assert.equal(textRow.noteImages.length, 0);
  app.add(); const imageRow = app.list.children[1];
  paste(imageRow, [photo, photo]); paste(imageRow, [photo]); await imageRow.attachmentQueue;
  assert.equal(imageRow.noteImages.length, 1); assert.equal(imageRow.querySelector('.image-count').textContent, '1/1');
  assert.equal(imageRow.querySelector('.attach-image').disabled, true);
  assert.equal(imageRow.querySelector('textarea').readOnly, true);
  const input = imageRow.querySelector('textarea'); input.value = 'must not coexist'; input.dispatchEvent({ type: 'input' });
  assert.equal(input.value, '');
  const saved = JSON.parse(app.disk.get(app.context.CopyNotesDeviceStorage.key));
  assert.equal(saved[1].text, ''); assert.deepEqual(saved[1].images, [photo.src]);
});

test('empty and text memos hide download, and image decoding errors release the editor', async () => {
  const app = boot(); const row = app.row();
  assert.equal(row.querySelector('.download-button').hidden, true);
  assert.equal(row.querySelector('.copy-button').disabled, true);
  app.context.CopyNotesImages.prepare = async () => { throw new Error('invalid image'); };
  paste(row, [photo]);
  assert.equal(row.querySelector('textarea').readOnly, true);
  await row.attachmentQueue;
  assert.equal(row.noteImages.length, 0);
  assert.equal(row.querySelector('textarea').readOnly, false);
  assert.equal(row.querySelector('.attach-image').disabled, false);
  const input = row.querySelector('textarea'); input.value = 'text'; input.dispatchEvent({ type: 'input' });
  assert.equal(row.querySelector('.copy-button').disabled, false);
  assert.equal(row.querySelector('.download-button').hidden, true);
});

test('image notes have independent copy and download actions; unsupported clipboard disables copy without disabling download', async () => {
  for (const clipboard of [true, false]) {
    const app = boot({ clipboard }); const row = app.row();
    row.querySelector('textarea').focus();
    paste(row, [photo, photo]); await row.attachmentQueue;
    assert.equal(row.ownerDocument.activeElement, row.querySelector(clipboard ? '.copy-button' : '.download-button'));
    assert.equal(row.classList.contains('has-attachment'), true);
    assert.equal(row.querySelector('.copy-button').disabled, !clipboard);
    assert.equal(row.querySelector('.download-button').hidden, false);
    assert.equal(row.querySelector('.download-button').disabled, false);
    row.querySelector('.copy-button').click(); await new Promise(setImmediate);
    assert.equal(app.copiedImages.length, clipboard ? 1 : 0);
    row.querySelector('.download-button').click(); await new Promise(setImmediate);
    assert.deepEqual(app.downloads[0], [photo.src]);
    assert.equal(row.noteImages.length, 1);
  }
});

test('device and shared tabs each accept five images in Other and reject a sixth, including overlapping pastes', async () => {
  const app = boot({ authenticated: true }); await app.ready; await new Promise(setImmediate);
  for (const tab of [0, 1]) {
    app.tab(tab);
    while (app.list.children.length < 6) app.add();
    const rows = [...app.list.children];
    for (const row of rows) paste(row, [photo]);
    await Promise.all(rows.map(row => row.attachmentQueue));
    assert.equal(app.list.children.filter(row => row.noteImages.length).length, 5);
    assert.equal(rows[5].noteImages.length, 0);
    assert.equal(rows[5].querySelector('.attach-image').disabled, false, 'the same button can still attach a video');
    assert.equal(rows[5].querySelector('.image-input').accept, 'video/*');
    paste(rows[5], [photo]);
    assert.match(app.context.document.querySelector('#status').textContent, /5件/);
    // Deleting one image memo releases a slot for the empty memo.
    rows[0].remove();
    const input = rows[5].querySelector('textarea'); input.dispatchEvent({ type: 'input' });
    assert.equal(rows[5].querySelector('.attach-image').disabled, false);
    paste(rows[5], [photo]); await rows[5].attachmentQueue;
    assert.equal(rows[5].noteImages.length, 1);
  }
});

test('device image capacity is five per small tab rather than five for the whole workspace', async () => {
  const categoryId = crypto.randomUUID();
  const savedDisk = new Map([['copynotes.categories.v1.device', JSON.stringify({
    categories: [{ id: categoryId, name: '仕事' }, { id: 'other', name: 'その他' }], selectedCategoryId: 'other',
  })]]);
  const app = boot({ savedDisk }); await app.ready;
  while (app.list.children.length < 6) app.add();
  const otherRows = [...app.list.children];
  for (const row of otherRows) paste(row, [photo]);
  await Promise.all(otherRows.map(row => row.attachmentQueue));
  assert.equal(otherRows.filter(row => row.noteImages.length).length, 5);

  const button = [...app.context.document.querySelector('#categoryChoices').children].find(item => item.dataset.categoryId === categoryId);
  const clickHandler = app.context.document.querySelector('#categoryBar').listeners.click.find(listener => !listener.capture).callback;
  clickHandler({ target: button, preventDefault() {}, stopPropagation() {} });
  while (app.list.children.length < 12) app.add();
  const workRows = [...app.list.children].slice(6);
  for (const row of workRows) paste(row, [photo]);
  await Promise.all(workRows.map(row => row.attachmentQueue));
  assert.equal(workRows.filter(row => row.noteImages.length).length, 5);
  assert.equal(app.list.children.filter(row => row.noteImages.length).length, 10);
});

test('a full-size attachment is durable before it appears and reloads with the same data', async () => {
  const { IDBFactory } = require('fake-indexeddb');
  const indexedDB = new IDBFactory();
  const src = 'data:image/png;base64,' + Buffer.alloc(20 * 1024 * 1024, 123).toString('base64');
  const app = boot({ indexedDB }); await app.ready;
  const row = app.row();
  paste(row, [{ type: 'image/png', src }]); await row.attachmentQueue;
  assert.equal(row.noteImages[0], src);
  assert.ok(app.disk.get(app.context.CopyNotesDeviceStorage.key).length < 300);
  const reloaded = boot({ indexedDB, savedDisk: app.disk }); await reloaded.ready;
  assert.equal(reloaded.row().noteImages[0], src);
});

test('the attachment button accepts one video per workspace alongside five images per small tab', async () => {
  const { IDBFactory } = require('fake-indexeddb');
  const indexedDB = new IDBFactory(), app = boot({ indexedDB, authenticated: true });
  await settled(app);
  const reference = app.context.CopyNotesVideos.prefix + crypto.randomUUID();
  const blob = new Blob(['original video'], { type: 'video/mp4' });
  await app.context.CopyNotesVideos.put(reference, blob, { mime: blob.type, bytes: blob.size, duration: 30 });
  app.context.CopyNotesVideos = { ...app.context.CopyNotesVideos, prepare: async () => reference };
  for (const tab of [0, 1]) {
    app.tab(tab);
    while (app.list.children.length < 8) app.add();
    const rows = [...app.list.children];
    for (const row of rows.slice(0, 2)) {
      const picker = row.querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' });
    }
    await Promise.all(rows.slice(0, 2).map(row => row.attachmentQueue));
    assert.equal(rows[0].noteImages[0], reference);
    assert.equal(rows[1].noteImages.length, 0);
    const secondVideo = rows[1].querySelector('.image-input'); secondVideo.files = [blob]; secondVideo.dispatchEvent({ type: 'change' });
    assert.match(app.context.document.querySelector('#status').textContent, /1本/);
    assert.equal(rows[0].querySelector('video').controls, true);
    assert.equal(rows[0].querySelector('.copy-button').disabled, true);
    assert.equal(rows[0].querySelector('.download-button').hidden, false);
    for (const row of rows.slice(1, 7)) paste(row, [photo]);
    await Promise.all(rows.slice(1, 7).map(row => row.attachmentQueue));
    assert.equal(rows.filter(row => row.noteImages[0] === photo.src).length, 5);
    assert.equal(rows[7].noteImages.length, 0);
    assert.equal(rows[7].querySelector('.attach-image').disabled, true);
    rows[0].remove(); rows[7].querySelector('textarea').dispatchEvent({ type: 'input' });
    assert.equal(rows[7].querySelector('.attach-image').disabled, false);
    assert.equal(rows[7].querySelector('.image-input').accept, 'video/*');
    const picker = rows[7].querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' });
    await rows[7].attachmentQueue;
    assert.equal(rows[7].noteImages[0], reference);
  }
});

test('video attachment remains available, but clipboard paste of video is rejected', async () => {
  const { IDBFactory } = require('fake-indexeddb');
  const indexedDB = new IDBFactory(), app = boot({ indexedDB, authenticated: true }); await settled(app);
  const reference = app.context.CopyNotesVideos.prefix + crypto.randomUUID(), blob = new Blob(['original'], { type: 'video/mp4' });
  await app.context.CopyNotesVideos.put(reference, blob, { mime: blob.type, bytes: blob.size, duration: 30 });
  app.context.CopyNotesVideos = { ...app.context.CopyNotesVideos, prepare: async () => reference };
  if (!app.row()) app.add();
  const videoRow = app.row(), picker = videoRow.querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' });
  await videoRow.attachmentQueue;
  assert.equal(videoRow.noteImages[0], reference);
  assert.equal(videoRow.querySelector('.copy-button').disabled, true);
  assert.equal(videoRow.querySelector('.download-button').hidden, false);

  app.add(); const empty = app.list.children.at(-1);
  empty.dispatchEvent({ type: 'paste', clipboardData: { getData: () => 'CopyNotes動画:' + reference } });
  assert.equal(empty.noteImages.length, 0);
  assert.equal(empty.querySelector('textarea').value, '');
  assert.match(app.context.document.querySelector('#status').textContent, /動画は貼り付けできません/);
  paste(empty, [blob]);
  assert.equal(empty.noteImages.length, 0);
  assert.match(app.context.document.querySelector('#status').textContent, /動画は貼り付けできません/);
});

test('video selection immediately shows a temporary preview and spinner, reserves the slot, then releases its preview URL', async () => {
  const { IDBFactory } = require('fake-indexeddb');
  const app = boot({ indexedDB: new IDBFactory() }); await settled(app);
  const row = app.row(), blob = new Blob(['original preview'], { type: 'video/mp4' });
  const reference = app.context.CopyNotesVideos.prefix + crypto.randomUUID();
  await app.context.CopyNotesVideos.put(reference, blob, { mime: blob.type, bytes: blob.size, duration: 30 });
  let finish;
  app.context.CopyNotesVideos = { ...app.context.CopyNotesVideos, prepare: () => new Promise(resolve => { finish = resolve; }) };
  const revoked = [];
  app.context.URL = class extends URL {
    static createObjectURL() { return 'blob:preview-' + crypto.randomUUID(); }
    static revokeObjectURL(url) { revoked.push(url); }
  };
  const picker = row.querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' });
  assert.equal(row.classList.contains('has-attachment'), true);
  assert.equal(row.querySelector('video').controls, false);
  const previewUrl = row.querySelector('video').src;
  assert.ok(previewUrl.startsWith('blob:preview-'));
  assert.equal(row.querySelector('.video-upload-status').hidden, false);
  assert.equal(row.querySelector('.video-spinner').hidden, false);
  assert.equal(row.querySelector('.video-retry').hidden, true);
  assert.equal(row.attributes['aria-busy'], 'true');
  assert.equal(row.querySelector('.copy-button').disabled, true);
  assert.equal(row.noteImages.length, 0, 'the provisional file never becomes a stored note reference');
  app.add(); const other = app.list.children.at(-1);
  paste(other, [blob]); assert.equal(other.noteImages.length, 0);
  assert.match(app.context.document.querySelector('#status').textContent, /動画は貼り付けできません/);
  await until(() => Boolean(finish)); finish(reference); await row.attachmentQueue;
  assert.equal(row.noteImages[0], reference);
  assert.equal(row.querySelector('video').controls, true);
  assert.equal(row.querySelector('.video-upload-status').hidden, true);
  assert.equal(row.attributes['aria-busy'], 'false');
  assert.ok(revoked.includes(previewUrl));
});

test('failed video preparation keeps the temporary attachment and retries the same file without reopening the picker', async () => {
  const { IDBFactory } = require('fake-indexeddb');
  const app = boot({ indexedDB: new IDBFactory() }); await settled(app);
  const blob = new Blob(['original retry'], { type: 'video/mp4' }), row = app.row();
  const reference = app.context.CopyNotesVideos.prefix + crypto.randomUUID();
  await app.context.CopyNotesVideos.put(reference, blob, { mime: blob.type, bytes: blob.size, duration: 30 });
  let attempts = 0;
  app.context.CopyNotesVideos = { ...app.context.CopyNotesVideos, prepare: async file => {
    assert.equal(file, blob); if (++attempts === 1) throw new Error('端末への保存に失敗'); return reference;
  } };
  const picker = row.querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' }); await row.attachmentQueue;
  assert.equal(row.querySelector('.video-upload-status').hidden, false);
  assert.equal(row.querySelector('.video-spinner').hidden, true);
  assert.equal(row.querySelector('.video-retry').hidden, false);
  assert.equal(row.querySelector('.video-retry').disabled, false);
  assert.match(row.querySelector('.video-retry').title, /保存に失敗/);
  assert.equal(row.attributes['aria-busy'], 'false');
  assert.equal(row.querySelector('textarea').readOnly, true);
  row.querySelector('.video-retry').click();
  assert.equal(row.querySelector('.video-spinner').hidden, false);
  await row.attachmentQueue;
  assert.equal(attempts, 2); assert.equal(row.noteImages[0], reference);
  assert.equal(row.querySelector('.video-upload-status').hidden, true);
});

test('settings replace notices, persist themes locally and never send a shared update', async () => {
  const app = boot({ authenticated: true }); await app.ready; await new Promise(setImmediate);
  const document = app.context.document;
  assert.equal(document.querySelector('#noticeButton'), null);
  assert.equal(document.querySelector('#settingsScope'), null);
  assert.equal(document.querySelector('#settingsStatus'), null);
  document.querySelector('#settingsButton').click();
  assert.equal(document.querySelector('#settingsDialog').open, true);
  const before = app.requests.length;
  const beforeStatus = document.querySelector('#status').textContent;
  const field = document.querySelector('#colorTheme'); field.value = 'dark'; field.dispatchEvent({ type: 'change' });
  await new Promise(setImmediate);
  assert.equal(document.dataset.theme, 'dark');
  assert.equal(app.requests.length, before);
  assert.equal(document.querySelector('#status').textContent, beforeStatus, 'successful theme changes are silent');
  assert.equal(JSON.parse(app.disk.get('copynotes.settings.v1')).theme, 'dark');
  assert.equal(app.disk.get('copynotes.shared.v4.room').includes('theme'), false);
  app.tab(1); app.tab(0); assert.equal(field.value, 'dark');
  document.querySelector('#closeSettings').click(); assert.equal(document.querySelector('#settingsDialog').open, false);
  document.querySelector('#settingsButton').click();
  document.querySelector('#modalBackdrop').click();
  assert.equal(document.querySelector('#settingsDialog').open, false);
  const reloaded = boot({ savedDisk: app.disk }); await reloaded.ready;
  assert.equal(reloaded.context.document.dataset.theme, 'dark');
  assert.equal(reloaded.context.document.querySelector('#colorTheme').value, 'dark');
  const otherDevice = boot({ authenticated: true }); await otherDevice.ready;
  assert.equal(otherDevice.context.document.dataset.theme, 'light');
});

test('detection switches repaint existing notes immediately, preserve text and persist independently of themes', async () => {
  const app = boot(); await settled(app);
  const document = app.context.document;
  document.createDocumentFragment = () => document.createElement('fragment');
  document.createTextNode = text => { const node = document.createElement('text'); node.textContent = text; return node; };
  app.context.libphonenumber = require('../assets/vendor/libphonenumber-max.js');
  for (const file of ['syntax.js', 'links.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), app.context);
  app.add();
  const row = app.row(), input = row.querySelector('textarea');
  const text = 'const phone = "090-1234-5678";\nconst email = "user@example.com";\nconst url = "https://example.com";';
  input.value = text; input.dispatchEvent({ type: 'input' });
  const links = () => row.querySelector('.note-highlight').querySelectorAll('a').map(anchor => anchor.href);
  const all = ['tel:+819012345678', 'mailto:user@example.com', 'https://example.com/'];
  assert.deepEqual(links(), all);
  assert.equal(row.classList.contains('is-code'), true);
  assert.equal(input.editorOptions.enabled(), true);
  const noteBefore = app.disk.get('copynotes.notes.v5');
  const requestsBefore = app.requests.length;
  const code = document.querySelector('#detectCode'), phone = document.querySelector('#detectPhone'), email = document.querySelector('#detectEmail');
  assert.equal(code.attributes['aria-checked'], 'true');
  phone.click(); assert.deepEqual(links(), all.slice(1));
  email.click(); assert.deepEqual(links(), all.slice(2));
  code.click(); assert.equal(row.classList.contains('is-code'), false);
  assert.equal(input.editorOptions.enabled(), false);
  assert.equal(input.attributes.autocorrect, 'on');
  assert.equal(code.textContent, 'OFF'); assert.equal(code.attributes['aria-checked'], 'false');
  assert.equal(input.value, text);
  assert.equal(app.disk.get('copynotes.notes.v5'), noteBefore);
  assert.equal(app.requests.length, requestsBefore, 'changing detection never sends a cloud request');
  const theme = document.querySelector('#colorTheme'); theme.value = 'dark'; theme.dispatchEvent({ type: 'change' });
  const reloaded = boot({ savedDisk: app.disk }); await settled(reloaded);
  for (const selector of ['#detectCode', '#detectPhone', '#detectEmail']) {
    assert.equal(reloaded.context.document.querySelector(selector).attributes['aria-checked'], 'false');
  }
  assert.equal(reloaded.context.document.querySelector('#colorTheme').value, 'dark');
  phone.click(); assert.deepEqual(links(), [all[0], all[2]]);
  email.click(); code.click(); assert.deepEqual(links(), all);
  assert.equal(row.classList.contains('is-code'), true);
  assert.equal(input.editorOptions.enabled(), true);
  app.disk.delete('copynotes.detection.v1');
  app.context.window.dispatchEvent({ type: 'storage', key: null });
  assert.equal(phone.textContent, 'ON');
});

test('device disables login, logout, refresh and sync; cloud tabs restore the applicable actions', async () => {
  for (const authenticated of [false, true]) {
    const app = boot({ authenticated }); await app.ready; await new Promise(setImmediate);
    const button = app.context.document.querySelector('#refreshNotes');
    const document = app.context.document;
    for (const selector of ['#accountButton', '#loginSubmit', '#logoutButton', '#syncNotes']) {
      assert.equal(document.querySelector(selector).disabled, true);
    }
    document.querySelector('#accountButton').click();
    assert.equal(Boolean(document.querySelector('#loginDialog').open), false);
    assert.equal(button.disabled, true);
    const count = app.requests.length; button.click(); await new Promise(setImmediate);
    assert.equal(app.requests.length, count);
    for (const tab of [1, 2]) {
      app.tab(tab); assert.equal(button.disabled, !authenticated);
      assert.equal(document.querySelector('#accountButton').disabled, false);
      assert.equal(document.querySelector('#syncNotes').disabled, !authenticated);
    }
    app.tab(0); assert.equal(button.disabled, true);
  }
});

test('manual refresh, sync and background polling keep temporary locks distinct from unavailable toolbar actions', async () => {
  let pending, finish;
  const app = boot({ authenticated: true, apiFetch: url => String(url).endsWith('/auth')
    ? Response.json({ authenticated: true, roomId: 'room' }) : pending || Response.json({ notes: [] }) });
  await settled(app);
  const document = app.context.document;
  app.tab(1);
  for (const action of ['#refreshNotes', '#syncNotes', 'automatic']) {
    pending = new Promise(resolve => { finish = resolve; });
    const before = app.requests.length;
    const operation = action === 'automatic' ? app.runAutoSync() : document.querySelector(action).click();
    await until(() => app.requests.length > before);
    for (const id of ['#accountButton', '#refreshNotes', '#syncNotes']) {
      const button = document.querySelector(id);
      assert.equal(button.disabled, true, `${action}: duplicate actions remain blocked`);
      assert.equal(button.attributes['aria-busy'], 'true', `${action}: busy actions retain their progress state`);
      button.click();
    }
    await new Promise(setImmediate);
    assert.equal(app.requests.length, before + 1);
    finish(Response.json({ notes: [] })); await operation;
    await until(() => !document.querySelector('#sharedTab').disabled);
    for (const id of ['#accountButton', '#refreshNotes', '#syncNotes']) {
      assert.equal(document.querySelector(id).disabled, false);
      assert.equal(document.querySelector(id).attributes['aria-busy'], 'false');
    }
    pending = null;
  }
  app.tab(0);
  pending = new Promise(resolve => { finish = resolve; });
  const operation = app.runAutoSync();
  for (const id of ['#refreshNotes', '#syncNotes']) {
    assert.equal(document.querySelector(id).disabled, true);
    assert.equal(document.querySelector(id).attributes['aria-busy'], 'false', 'device actions stay unavailable during background work');
  }
  assert.equal(document.querySelector('#accountButton').disabled, true);
  assert.equal(document.querySelector('#accountButton').attributes['aria-busy'], 'false');
  finish(Response.json({ notes: [] })); await operation;
});

test('expired authentication clears busy styling and leaves shared actions unavailable', async () => {
  let pending, finish;
  const app = boot({ authenticated: true, apiFetch: url => String(url).endsWith('/auth')
    ? Response.json({ authenticated: true, roomId: 'room' }) : pending || Response.json({ notes: [] }) });
  await settled(app); app.tab(1);
  pending = new Promise(resolve => { finish = resolve; });
  const operation = app.runAutoSync();
  finish(Response.json({ error: 'expired' }, { status: 401 })); await operation;
  const document = app.context.document;
  assert.equal(document.querySelector('#accountButton').disabled, false);
  assert.equal(document.querySelector('#accountButton').textContent, 'ログイン');
  for (const id of ['#accountButton', '#refreshNotes', '#syncNotes']) assert.equal(document.querySelector(id).attributes['aria-busy'], 'false');
  for (const id of ['#refreshNotes', '#syncNotes']) assert.equal(document.querySelector(id).disabled, true);
});

test('theme input repaints the top edge before settings closes or selection change is committed', async () => {
  const app = boot(); await app.ready;
  const document = app.context.document;
  document.querySelector('#settingsButton').click();
  const field = document.querySelector('#colorTheme'); field.value = 'rose';
  field.dispatchEvent({ type: 'input' });
  assert.equal(document.querySelector('#settingsDialog').open, true);
  assert.equal(document.dataset.theme, 'rose');
  assert.equal(document.querySelector('.system-bar-background').style.backgroundColor, '#f8edf0');
  assert.equal(JSON.parse(app.disk.get('copynotes.settings.v1')).theme, 'rose');
  field.dispatchEvent({ type: 'change' });
  assert.equal(document.querySelector('#settingsDialog').open, true);
  assert.equal(document.querySelector('.system-bar-background').style.backgroundColor, '#f8edf0');
});

test('settings and account overlays preserve header spacing if iOS reduces its safe area', async () => {
  for (const trigger of ['#settingsButton', '#accountButton']) {
    const layout = { top: '59px', inset: '59px' };
    const app = boot({ layout }); await app.ready; await new Promise(setImmediate);
    const document = app.context.document;
    if (trigger === '#accountButton') app.tab(1);
    document.querySelector(trigger).click();
    assert.equal(document.style['--overlay-notes-top'], '59px');
    assert.equal(document.style['--overlay-inset-top'], '59px');
    layout.top = '20px'; layout.inset = '0px';
    assert.equal(app.context.getComputedStyle(document.querySelector('.notes')).paddingTop, '59px');
    assert.equal(app.context.getComputedStyle(document.querySelector('.system-bar-background')).height, '59px');
    if (trigger === '#settingsButton') {
      const field = document.querySelector('#colorTheme'); field.value = 'navy'; field.dispatchEvent({ type: 'change' });
      assert.equal(document.style['--overlay-notes-top'], '59px');
      assert.equal(document.dataset.theme, 'navy');
    }
    // The page handles Escape without entering the native modal compositor.
    const dialog = document.querySelector(trigger === '#settingsButton' ? '#settingsDialog' : '#loginDialog');
    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(dialog.open, false);
    assert.equal(document.style['--overlay-notes-top'], '59px', 'release waits for the next layout frame');
    layout.top = '59px'; layout.inset = '59px'; app.flushFrames();
    assert.equal(document.style['--overlay-notes-top'], undefined);
    assert.equal(document.style['--overlay-inset-top'], undefined);
    assert.equal(app.context.getComputedStyle(document.querySelector('.notes')).paddingTop, '59px');
  }
});

test('settings, login and logout retain normal-page top spacing when the safe area grows', async () => {
  for (const authenticated of [false, true]) for (const trigger of ['#settingsButton', '#accountButton']) {
    const layout = { top: '20px', inset: '0px' };
    const app = boot({ layout, authenticated }); await settled(app);
    const document = app.context.document;
    if (trigger === '#accountButton') app.tab(1);
    document.querySelector(trigger).click();
    const notes = document.querySelector('.notes'), edge = document.querySelector('.system-bar-background');
    assert.equal(document.style['--overlay-notes-top'], '20px');
    assert.equal(document.style['--overlay-inset-top'], '16px');
    layout.top = '59px'; layout.inset = '59px';
    assert.equal(app.context.getComputedStyle(notes).paddingTop, '20px');
    assert.equal(app.context.getComputedStyle(edge).height, '16px');
    if (trigger === '#settingsButton') {
      const field = document.querySelector('#colorTheme'); field.value = 'mint'; field.dispatchEvent({ type: 'input' });
      assert.equal(edge.style.backgroundColor, '#eaf4ee');
      assert.equal(document.style.backgroundColor, '#eaf4ee');
      assert.equal(app.context.getComputedStyle(notes).paddingTop, '20px');
      assert.equal(app.context.getComputedStyle(edge).height, '16px');
    }
    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    layout.top = '20px'; layout.inset = '0px'; app.flushFrames();
    assert.equal(app.context.getComputedStyle(notes).paddingTop, '20px');
    assert.equal(app.context.getComputedStyle(edge).height, '16px');
    assert.equal(document.style['--overlay-notes-top'], undefined);
  }
});

test('closing one overlay cannot release another overlay spacing, including a failed open', async () => {
  const app = boot({ layout: { top: '59px', inset: '59px' } }); await app.ready; await new Promise(setImmediate);
  const document = app.context.document;
  document.querySelector('#settingsButton').click();
  document.querySelector('#closeSettings').click();
  app.tab(1);
  document.querySelector('#accountButton').click(); app.flushFrames();
  assert.equal(document.style['--overlay-notes-top'], '59px');
  document.querySelector('#loginDialog').close(); app.flushFrames();
  assert.equal(document.style['--overlay-notes-top'], undefined);
  document.querySelector('#settingsDialog').show = () => { throw new Error('cannot open'); };
  assert.throws(() => document.querySelector('#settingsButton').click(), /cannot open/);
  assert.equal(document.style['--overlay-notes-top'], undefined);
  assert.equal(document.style['--overlay-inset-top'], undefined);
  assert.equal(document.querySelector('#modalBackdrop').hidden, true);
  assert.equal(document.querySelector('.notes').inert, false);
});

test('page overlays trap focus, block background interaction and restore the opener without a native modal', async () => {
  const app = boot(); await app.ready; await new Promise(setImmediate);
  const document = app.context.document;
  const trigger = document.querySelector('#settingsButton'), dialog = document.querySelector('#settingsDialog');
  const close = document.querySelector('#closeSettings'), select = document.querySelector('#colorTheme');
  dialog.append(close, select);
  close.getClientRects = select.getClientRects = () => [{}];
  trigger.focus(); trigger.click();
  assert.equal(dialog.open, true);
  assert.equal(document.querySelector('#modalBackdrop').hidden, false);
  assert.equal(document.querySelector('.notes').inert, true);
  assert.equal(document.querySelector('#noteMenu').inert, true);
  assert.equal(document.documentElement.dataset.overlayOpen, 'true');
  assert.equal(document.activeElement, document.body);
  document.dispatchEvent({ type: 'keydown', key: 'Tab' }); assert.equal(document.activeElement, close);
  document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true }); assert.equal(document.activeElement, select);
  document.dispatchEvent({ type: 'keydown', key: 'Tab' }); assert.equal(document.activeElement, close);
  select.value = 'mint'; select.dispatchEvent({ type: 'input' });
  assert.equal(document.querySelector('.system-bar-background').style.backgroundColor, '#eaf4ee');
  assert.equal(dialog.open, true);
  document.dispatchEvent({ type: 'keydown', key: 'Escape' }); app.flushFrames();
  assert.equal(dialog.open, false);
  assert.equal(document.querySelector('#modalBackdrop').hidden, true);
  assert.equal(document.querySelector('.notes').inert, false);
  assert.equal(document.querySelector('#noteMenu').inert, false);
  assert.equal(document.documentElement.dataset.overlayOpen, undefined);
  assert.equal(document.activeElement, trigger);
});

test('opening settings, login and logout never leaves a control focused', async () => {
  for (const authenticated of [false, true]) {
    const app = boot({ authenticated }); await app.ready; await new Promise(setImmediate);
    const document = app.context.document;
    for (const [triggerId, dialogId] of [['#settingsButton', '#settingsDialog'], ['#accountButton', '#loginDialog']]) {
      if (triggerId === '#accountButton') app.tab(1);
      const trigger = document.querySelector(triggerId); trigger.focus(); trigger.click();
      assert.equal(document.querySelector(dialogId).open, true);
      assert.equal(document.activeElement, document.body);
      for (const id of ['#closeSettings', '#closeLogin', '#loginNumber', '#logoutButton']) assert.notEqual(document.activeElement, document.querySelector(id));
      document.querySelector(dialogId).close(); app.flushFrames();
    }
  }
});

test('Escape cannot dismiss an account overlay while authentication is in flight', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const app = boot({ apiFetch: (url, options) => options.method === 'POST' ? pending : Response.json({ authenticated: false }) });
  await settled(app);
  app.tab(1);
  const document = app.context.document;
  document.querySelector('#accountButton').click();
  document.querySelector('#loginNumber').value = '00123';
  document.querySelector('#loginForm').dispatchEvent({ type: 'submit' });
  document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(document.querySelector('#loginDialog').open, true);
  finish(Response.json({ error: 'invalid code' }, { status: 401 }));
  await until(() => !document.querySelector('#sharedTab').disabled);
  document.dispatchEvent({ type: 'keydown', key: 'Escape' }); app.flushFrames();
  assert.equal(document.querySelector('#loginDialog').open, false);
  assert.equal(document.querySelector('.notes').inert, false);
});

async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'application did not settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function authFixture(t, origin = 'http://127.0.0.1:5500', config) {
  const { createDatabase } = require('../lib/sqlite-adapter.cjs');
  const admin = require('../lib/login-admin.cjs');
  const { handleApi } = await import('../lib/cloud-api.mjs');
  const db = createDatabase(); t.after(() => db.close());
  db.batch(admin.prepare(db, admin.issue('00123')));
  db.batch(admin.prepare(db, admin.issue('G0123')));
  const sessionDisk = new Map();
  let offline = false;
  const create = (options = {}) => boot({ origin, sessionDisk, config, ...options, apiFetch: async (url, requestOptions) => {
    if (offline) throw new TypeError('offline');
    await options.beforeRequest?.(url, requestOptions);
    return handleApi(new Request(url, { ...requestOptions, headers: { ...requestOptions.headers, Origin: origin, 'Sec-Fetch-Site': 'cross-site' } }), { DB: db });
  } });
  return { db, sessionDisk, create, setOffline: value => { offline = value; } };
}
async function settled(app) {
  await app.ready;
  await until(() => !app.context.document.querySelector('#sharedTab').disabled);
}
async function login(app, code = '00123') {
  await settled(app);
  const document = app.context.document;
  if (document.querySelector('#deviceTab').attributes['aria-selected'] === 'true') app.tab(1);
  document.querySelector('#loginNumber').value = code;
  document.querySelector('#loginForm').dispatchEvent({ type: 'submit' });
  await until(() => document.querySelector('#accountButton').textContent === 'ログイン中' && !document.querySelector('#accountButton').disabled);
}

test('shared and group video uploads show a spinner through note acknowledgement, retain failure across tabs and retry successfully', async t => {
  const { IDBFactory } = require('fake-indexeddb');
  for (const [code, tab, failingPath] of [['00123', 1, '/images'], ['G0123', 2, '/notes']]) {
    const fixture = await authFixture(t);
    let block = false, started = false, fail;
    const gate = new Promise((resolve, reject) => { fail = reject; }); gate.catch(() => {});
    const app = fixture.create({ indexedDB: new IDBFactory(), beforeRequest: async (url, options) => {
      if (block && options.method === 'POST' && String(url).endsWith(failingPath)) { started = true; await gate; }
    } });
    await login(app, code); app.tab(tab); if (!app.row()) app.add();
    const row = app.row(), blob = new Blob(['original shared video'], { type: 'video/mp4' });
    const reference = app.context.CopyNotesVideos.prefix + crypto.randomUUID();
    await app.context.CopyNotesVideos.put(reference, blob, { mime: blob.type, bytes: blob.size, duration: 30 });
    app.context.CopyNotesVideos = { ...app.context.CopyNotesVideos, prepare: async () => reference };
    const picker = row.querySelector('.image-input'); picker.files = [blob]; picker.dispatchEvent({ type: 'change' }); await row.attachmentQueue;
    assert.equal(row.querySelector('.video-spinner').hidden, false, 'spinner continues while waiting to synchronize');
    block = true; const syncing = app.runAutoSync(); await until(() => started);
    assert.equal(row.querySelector('.video-upload-status').hidden, false);
    assert.equal(row.querySelector('.video-spinner').hidden, false);
    assert.equal(row.attributes['aria-busy'], 'true');
    app.tab(0);
    fail(new TypeError('offline')); assert.equal(await syncing, false);
    app.tab(tab); const failed = app.row();
    assert.equal(failed.noteImages[0], reference);
    assert.equal(failed.querySelector('.video-spinner').hidden, true);
    assert.equal(failed.querySelector('.video-retry').hidden, false);
    assert.equal(failed.querySelector('.video-retry').disabled, false);
    block = false; failed.querySelector('.video-retry').click();
    assert.equal(failed.querySelector('.video-spinner').hidden, false);
    assert.equal(failed.querySelector('.video-retry').hidden, true);
    assert.equal(await failed.videoRetry, true);
    assert.equal(app.row().noteImages[0], reference);
    assert.equal(app.row().querySelector('.video-upload-status').hidden, true);
    assert.equal(app.row().attributes['aria-busy'], 'false');
    assert.equal(fixture.db.prepare("SELECT COUNT(*) AS count FROM shared_notes WHERE images LIKE '%copynotes-video:%'").first().count, 1);
  }
});

test('shared ordering travels between two app sessions, survives edits and retries after offline reload', async t => {
  const fixture = await authFixture(t);
  const a = fixture.create(); await login(a); a.tab(1);
  for (const text of ['first', 'second', 'third']) {
    a.add(); const input = a.list.children.at(-1).querySelector('textarea');
    input.value = text; input.dispatchEvent({ type: 'input' });
  }
  await a.runAutoSync();
  const b = fixture.create({ sessionDisk: new Map() }); await login(b); await b.runAutoSync();
  assert.deepEqual(noteTexts(b), ['first', 'second', 'third']);
  a.row().querySelector('.reorder-handle').dispatchEvent({ type: 'keydown', key: 'End' });
  assert.deepEqual(noteTexts(a), ['second', 'third', 'first']);
  await a.runAutoSync(); await b.runAutoSync();
  assert.deepEqual(noteTexts(b), ['second', 'third', 'first']);
  const input = b.row().querySelector('textarea');
  input.value = 'second edited'; input.dispatchEvent({ type: 'input' });
  await b.runAutoSync(); await a.runAutoSync();
  assert.deepEqual(noteTexts(a), ['second edited', 'third', 'first']);

  fixture.setOffline(true);
  a.row().querySelector('.reorder-handle').dispatchEvent({ type: 'keydown', key: 'End' });
  assert.equal(await a.runAutoSync(), false);
  const reloaded = fixture.create({ savedDisk: a.disk }); await settled(reloaded);
  fixture.setOffline(false);
  // Reauthenticate after the failed reload, retaining the original room's draft order.
  await login(reloaded); reloaded.tab(1); await reloaded.runAutoSync(); await b.runAutoSync();
  assert.deepEqual(noteTexts(reloaded), ['third', 'first', 'second edited']);
  assert.deepEqual(noteTexts(b), ['third', 'first', 'second edited']);
});

test('local 5500 reloads restore a real bearer session, and logout clears it', async t => {
  for (const origin of ['http://localhost:5500', 'http://127.0.0.1:5500', 'http://[::1]:5500']) {
    const fixture = await authFixture(t, origin);
    const initial = fixture.create(); await login(initial);
    assert.equal(fixture.sessionDisk.size, 1);
    const saved = JSON.parse([...fixture.sessionDisk.values()][0]);
    assert.deepEqual(Object.keys(saved).sort(), ['expiresAt', 'token']);
    assert.match(saved.token, /^[a-f0-9]{64}$/);
    const reloaded = fixture.create(); await settled(reloaded);
    const document = reloaded.context.document;
    assert.equal(document.querySelector('#accountButton').textContent, 'ログイン中');
    assert.equal(reloaded.requests[0].options.headers.Authorization, 'Bearer ' + saved.token);
    assert.equal(reloaded.requests[0].options.credentials, 'omit');
    reloaded.tab(1);
    document.querySelector('#logoutButton').click();
    await until(() => document.querySelector('#accountButton').textContent === 'ログイン' && !document.querySelector('#sharedTab').disabled);
    assert.equal(fixture.sessionDisk.size, 0);
    const afterLogout = fixture.create(); await settled(afterLogout);
    assert.equal(afterLogout.context.document.querySelector('#accountButton').textContent, 'ログイン');
  }
});

test('expired and server-revoked preview sessions are removed rather than restored', async t => {
  const fixture = await authFixture(t);
  const first = fixture.create(); await login(first);
  const [key, serialized] = [...fixture.sessionDisk][0];
  fixture.sessionDisk.set(key, JSON.stringify({ ...JSON.parse(serialized), expiresAt: Date.now() - 1 }));
  const expired = fixture.create(); await settled(expired);
  assert.equal(expired.requests[0].options.headers.Authorization, undefined);
  assert.equal(fixture.sessionDisk.size, 0);
  await login(expired);
  fixture.db.prepare('UPDATE sessions SET expires_at = 0').run();
  expired.context.document.querySelector('#refreshNotes').click();
  await until(() => expired.context.document.querySelector('#accountButton').textContent === 'ログイン');
  assert.equal(fixture.sessionDisk.size, 0);
});

test('temporary preview network failures preserve the session for a later reload', async t => {
  const fixture = await authFixture(t);
  const first = fixture.create(); await login(first);
  fixture.setOffline(true);
  const offline = fixture.create(); await settled(offline);
  assert.equal(fixture.sessionDisk.size, 1);
  fixture.setOffline(false);
  const online = fixture.create(); await settled(online);
  assert.equal(online.context.document.querySelector('#accountButton').textContent, 'ログイン中');
});

test('GitHub Pages keeps its existing memory-only session behavior', async t => {
  const fixture = await authFixture(t, 'https://itachi-kun-itc.github.io', { apiBase: 'https://copynotes-bjx.pages.dev' });
  const first = fixture.create(); await login(first);
  assert.equal(fixture.sessionDisk.size, 0);
  const reloaded = fixture.create(); await settled(reloaded);
  assert.equal(reloaded.context.document.querySelector('#accountButton').textContent, 'ログイン');
});

test('the unified login routes G numbers to the third tab and three people share group changes', async t => {
  const fixture = await authFixture(t);
  const a = fixture.create(); await login(a);
  a.add(); a.row().querySelector('textarea').value = 'private shared memo';
  a.row().querySelector('textarea').dispatchEvent({ type: 'input' });
  a.tab(2); await login(a, 'G0123');
  assert.deepEqual(noteTexts(a), []);
  assert.equal(a.context.document.querySelector('#groupTab').attributes['aria-selected'], 'true');
  a.add(); a.row().querySelector('textarea').value = 'group memo';
  a.row().querySelector('textarea').dispatchEvent({ type: 'input' });
  await a.runAutoSync();
  const groupKey = a.requests.find(request => request.options.method === 'POST' && request.options.headers['X-CopyNotes-Workspace'] === 'group' && String(request.url).endsWith('/notes')).options.headers['X-CopyNotes-Room'];
  const rows = fixture.db.prepare('SELECT room_id, content FROM shared_notes').all().results;
  assert.equal(rows.find(note => note.content === 'group memo').room_id, groupKey);
  assert.notEqual(rows.find(note => note.content === 'private shared memo').room_id, groupKey, 'pending private notes sync to their own room after switching');
  for (let person = 0; person < 2; person++) {
    const b = fixture.create({ sessionDisk: new Map() }); await login(b, 'G0123');
    assert.deepEqual(noteTexts(b), ['group memo', ...Array.from({ length: person }, (_, index) => 'person ' + index)]);
    b.add(); b.list.children.at(-1).querySelector('textarea').value = 'person ' + person;
    b.list.children.at(-1).querySelector('textarea').dispatchEvent({ type: 'input' });
    await b.runAutoSync();
  }
  await a.runAutoSync();
  assert.deepEqual(noteTexts(a), ['group memo', 'person 0', 'person 1']);
  a.tab(1); assert.deepEqual(noteTexts(a), ['private shared memo']);
  a.tab(2); assert.deepEqual(noteTexts(a), ['group memo', 'person 0', 'person 1']);
  assert.equal(fixture.sessionDisk.size, 2, 'both login tokens coexist');
  a.context.document.querySelector('#logoutButton').click();
  await until(() => !a.context.document.querySelector('#sharedTab').disabled);
  assert.equal(fixture.sessionDisk.size, 1);
  a.tab(1); assert.deepEqual(noteTexts(a), ['private shared memo']);
  assert.equal(a.context.document.querySelector('#accountButton').textContent, 'ログイン中');
  a.tab(2); assert.deepEqual(noteTexts(a), []);
  assert.equal(a.context.document.querySelector('#addNote').disabled, true);
});

test('group drafts, images and login survive preview reload and a revoked group cannot log out the shared session', async t => {
  const fixture = await authFixture(t);
  const a = fixture.create(); await login(a); a.tab(2); await login(a, 'G0123');
  fixture.setOffline(true);
  a.add(); paste(a.row(), [photo]);
  await until(() => a.row().noteImages.length === 1);
  assert.equal(await a.runAutoSync(), false);
  fixture.setOffline(false);
  const reloaded = fixture.create({ savedDisk: a.disk }); await settled(reloaded);
  reloaded.tab(2);
  assert.equal(reloaded.context.document.querySelector('#accountButton').textContent, 'ログイン中');
  assert.deepEqual(Array.from(reloaded.row().noteImages), [photo.src]);
  await reloaded.runAutoSync();
  assert.equal(fixture.db.prepare("SELECT COUNT(*) AS count FROM shared_notes WHERE images <> '[]'").first().count, 1);
  reloaded.add(); const input = reloaded.list.children.at(-1).querySelector('textarea');
  input.value = 'pending group edit'; input.dispatchEvent({ type: 'input' });
  reloaded.tab(1);
  const admin = require('../lib/login-admin.cjs');
  fixture.db.batch(admin.prepare(fixture.db, admin.remove('G0123')));
  assert.equal(await reloaded.runAutoSync(), false);
  assert.equal(reloaded.context.document.querySelector('#accountButton').textContent, 'ログイン中');
  reloaded.tab(2);
  assert.equal(reloaded.context.document.querySelector('#accountButton').textContent, 'ログイン');
  assert.equal(reloaded.context.document.querySelector('#addNote').disabled, true);
  assert.equal(fixture.sessionDisk.size, 1);
});
