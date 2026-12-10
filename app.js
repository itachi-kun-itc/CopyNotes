"use strict";

(async () => {
  // Keep the app at a fixed scale, including while an input has focus.
  document.addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey
      && (["+", "=", "-", "_", "0"].includes(event.key)
        || ["Equal", "Minus", "Digit0", "NumpadAdd", "NumpadSubtract", "Numpad0"].includes(event.code))) {
      event.preventDefault();
    }
  }, { capture: true });
  document.addEventListener("wheel", event => {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
  }, { capture: true, passive: false });
  for (const type of ["touchstart", "touchmove"]) {
    document.addEventListener(type, event => {
      if (event.touches.length > 1) event.preventDefault();
    }, { capture: true, passive: false });
  }
  // Safari also exposes trackpad and pinch zoom through gesture events.
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(type, event => event.preventDefault(), { capture: true, passive: false });
  }
  document.addEventListener("selectstart", event => {
    if (!event.target.closest?.("input, textarea")) event.preventDefault();
  });

  function removeLegacyData() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("expence-tracker-")) localStorage.removeItem(key);
      }
    } catch {
      // Storage may be unavailable in restricted browser sessions.
    }
  }

  removeLegacyData();
  const list = document.querySelector("#noteList");
  const template = document.querySelector("#noteTemplate");
  const status = document.querySelector("#status");
  const menu = document.querySelector("#noteMenu");
  const deleteButton = document.querySelector("#deleteNote");
  const addButton = document.querySelector("#addNote");
  const notesScroller = document.querySelector('.notes-scroll');
  let resizeFrame = null;

  // The toolbar and tabs must never forward wheel/touch scrolling to the page.
  for (const type of ['wheel', 'touchmove']) {
    document.querySelector('.notes').addEventListener(type, event => {
      if (!event.target.closest?.('.notes-scroll')) event.preventDefault();
    }, { passive: false });
  }
  let statusTimer;
  let storageWarningShown = false;
  const attachmentStorage = globalThis.indexedDB ? await CopyNotesAttachmentStorage.open({
    storage: localStorage, indexedDB: globalThis.indexedDB, onError: storageWarning,
  }) : null;
  const noteStorage = attachmentStorage || localStorage;
  const imageTransfers = Object.fromEntries(['shared', 'group'].map(workspace =>
    [workspace, CopyNotesImageTransfer.create((path, method, body) => request(path, method, body, workspace))]));
  let menuRow = null;
  let menuPoint = { x: 0, y: 0 };
  const sharing = CopyNotesSharing;
  const apiBase = (globalThis.CopyNotesConfig?.apiBase || '').replace(/\/$/, '');
  const crossOriginApi = Boolean(apiBase && new URL(apiBase).origin !== location.origin);
  // Static local previews retain the short-lived token across tab reloads.
  // The storage key also binds it to this API; login numbers are never saved.
  const persistApiSession = crossOriginApi && Boolean(globalThis.CopyNotesConfig?.persistSession);
  const apiSessionKey = 'copynotes.preview-session.v1.' + apiBase;
  const apiSessions = { shared: '', group: '' };
  const sessionKey = workspace => apiSessionKey + (workspace === 'group' ? '.group' : '');
  if (persistApiSession) for (const workspace of ['shared', 'group']) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(sessionKey(workspace)));
      if (/^[a-f0-9]{64}$/.test(saved?.token) && Number.isFinite(saved.expiresAt) && saved.expiresAt > Date.now()) apiSessions[workspace] = saved.token;
      else sessionStorage.removeItem(sessionKey(workspace));
    } catch { /* Use the current tab's in-memory session if storage is blocked. */ }
  }
  const refreshButton = document.querySelector('#refreshNotes');
  const syncButton = document.querySelector('#syncNotes');
  const settingsButton = document.querySelector('#settingsButton');
  const settingsDialog = document.querySelector('#settingsDialog');
  const closeSettings = document.querySelector('#closeSettings');
  const colorTheme = document.querySelector('#colorTheme');
  const detectionKey = 'copynotes.detection.v1';
  const detectionFields = [['code', '#detectCode'], ['phone', '#detectPhone'], ['email', '#detectEmail']]
    .map(([name, selector]) => [name, document.querySelector(selector)]);
  let detection = readDetection();
  function readDetection() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(detectionKey)); } catch { /* Keep detection enabled by default. */ }
    return Object.fromEntries(['code', 'phone', 'email'].map(name => [name, typeof saved?.[name] === 'boolean' ? saved[name] : true]));
  }
  const accountButton = document.querySelector('#accountButton');
  const deviceTab = document.querySelector('#deviceTab');
  const sharedTab = document.querySelector('#sharedTab');
  const groupTab = document.querySelector('#groupTab');
  const categoryBar = document.querySelector('#categoryBar');
  const categoryChoices = document.querySelector('#categoryChoices');
  const otherCategoryButton = document.querySelector('#otherCategory');
  const addCategoryButton = document.querySelector('#addCategory');
  const categoryActions = document.querySelector('#categoryActions');
  const defaultCategories = () => [{ id: 'other', name: 'その他' }];
  function normalizeCategories(value) {
    if (!Array.isArray(value)) return defaultCategories();
    const ids = new Set(), names = new Set(['その他'.toLocaleLowerCase('ja')]);
    const result = [];
    ids.add('other');
    for (const item of value) {
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || item.id === 'other') continue;
      const name = item.name.trim(), normalized = name.toLocaleLowerCase('ja');
      if (!name || Array.from(name).length > 40 || ids.has(item.id) || names.has(normalized)) continue;
      ids.add(item.id); names.add(normalized); result.push({ id: item.id, name });
      if (result.length === 99) break;
    }
    return [...result, ...defaultCategories()];
  }
  const categoryCacheKey = (workspace, room) => 'copynotes.categories.v1.' + workspace + (workspace === 'device' ? '' : '.' + room);
  function readCategoryCache(workspace, room = '') {
    try {
      const value = JSON.parse(localStorage.getItem(categoryCacheKey(workspace, room)) || 'null');
      const legacy = Array.isArray(value) ? { categories: value } : value;
      return { categories: normalizeCategories(legacy?.categories), dirty: Boolean(legacy?.dirty), mutationId: legacy?.mutationId || null,
        selectedCategoryId: legacy?.selectedCategoryId || 'other' };
    } catch { return { categories: defaultCategories(), dirty: false, mutationId: null, selectedCategoryId: 'other' }; }
  }
  function writeCategoryCache(workspace, room, state) {
    try { localStorage.setItem(categoryCacheKey(workspace, room), JSON.stringify({ categories: state.categories,
      dirty: Boolean(state.categoriesDirty), mutationId: state.categoriesMutationId || null,
      selectedCategoryId: state.selectedCategoryId || 'other' })); }
    catch { storageWarning(); }
  }
  let tabMotion;
  let workspaceTabBar;
  const syncStatus = document.querySelector('#syncStatus');
  const sharingLogin = document.querySelector('#sharingLogin');
  const loginDialog = document.querySelector('#loginDialog');
  const categoryDialog = document.querySelector('#categoryDialog');
  const deleteCategoryDialog = document.querySelector('#deleteCategoryDialog');
  const categoryForm = document.querySelector('#categoryForm');
  const categoryTitle = document.querySelector('#categoryTitle');
  const categoryNameInput = document.querySelector('#categoryName');
  const categoryNameError = document.querySelector('#categoryNameError');
  const closeCategoryDialog = document.querySelector('#closeCategoryDialog');
  const cancelCategoryDialog = document.querySelector('#cancelCategoryDialog');
  const deleteCategoryHelp = document.querySelector('#deleteCategoryHelp');
  const closeDeleteCategoryDialog = document.querySelector('#closeDeleteCategoryDialog');
  const confirmDeleteCategoryButton = document.querySelector('#confirmDeleteCategory');
  const cancelDeleteCategoryButton = document.querySelector('#cancelDeleteCategory');
  const loginForm = document.querySelector('#loginForm');
  const loginFields = document.querySelector('#loginFields');
  const loginTitle = document.querySelector('#loginTitle');
  const loginHelp = document.querySelector('#loginHelp');
  const loginNumber = document.querySelector('#loginNumber');
  const loginError = document.querySelector('#loginError');
  const loginSubmit = document.querySelector('#loginSubmit');
  const logoutButton = document.querySelector('#logoutButton');
  const closeLogin = document.querySelector('#closeLogin');
  const modalDialogs = [loginDialog, categoryDialog, deleteCategoryDialog, settingsDialog];
  const modalBackdrop = document.querySelector('#modalBackdrop');
  const returnFocus = new Map();
  const currentModal = () => modalDialogs.find(dialog => dialog.open);
  function releaseModalLayout() {
    if (currentModal()) return;
    document.documentElement.style.removeProperty('--overlay-notes-top');
    document.documentElement.style.removeProperty('--overlay-inset-top');
    delete document.documentElement.dataset.overlayOpen;
    modalBackdrop.hidden = true;
    document.querySelector('.notes').inert = false;
    menu.inert = false;
  }
  function openModal(dialog, { focusTarget = null, returnTarget = null } = {}) {
    if (dialog.open) return;
    const previousFocus = document.activeElement;
    if (!currentModal()) {
      // Capture exact normal-page geometry before the overlay/picker can grow
      // or shrink the safe area. CSS uses these values as overrides, not minima.
      const rootStyle = document.documentElement.style;
      rootStyle.setProperty('--overlay-notes-top', getComputedStyle(document.querySelector('.notes')).paddingTop);
      rootStyle.setProperty('--overlay-inset-top', getComputedStyle(document.querySelector('.system-bar-background')).height);
    }
    for (const other of modalDialogs) if (other !== dialog && other.open) other.close();
    closeMenu();
    returnFocus.set(dialog, returnTarget || (previousFocus && !modalDialogs.some(item => item.contains(previousFocus))
      ? previousFocus : dialog === settingsDialog ? settingsButton : dialog === categoryDialog ? addCategoryButton : accountButton));
    document.documentElement.dataset.overlayOpen = 'true';
    modalBackdrop.hidden = false;
    document.querySelector('.notes').inert = true;
    menu.inert = true;
    try {
      // Avoid the native modal/top-layer compositor: iOS Home Screen apps can
      // freeze their status-bar tint until a showModal() dialog is dismissed.
      dialog.show();
      if (focusTarget) focusTarget.focus({ preventScroll: true });
      else if (dialog.contains(document.activeElement)) document.activeElement.blur();
    } catch (error) { returnFocus.delete(dialog); releaseModalLayout(); throw error; }
  }
  for (const dialog of modalDialogs) {
    dialog.addEventListener('close', () => {
      const previousFocus = returnFocus.get(dialog); returnFocus.delete(dialog);
      requestAnimationFrame(() => {
        if (currentModal()) return;
        releaseModalLayout();
        if (previousFocus?.isConnected && !previousFocus.disabled) previousFocus.focus({ preventScroll: true });
      });
    });
  }
  modalBackdrop.addEventListener('click', event => {
    const dialog = currentModal();
    if (event.target !== modalBackdrop || !dialog || dialog === loginDialog && (!authenticated || busy)) return;
    dialog.close();
  });
  document.addEventListener('keydown', event => {
    const dialog = currentModal(); if (!dialog) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopImmediatePropagation();
      if (dialog !== loginDialog || !busy) dialog.close();
    } else if (event.key === 'Tab') {
      const controls = Array.from(dialog.querySelectorAll('button, input, select, textarea, a[href], [tabindex]'))
        .filter(element => !element.disabled && element.tabIndex !== -1 && element.getClientRects().length);
      const first = controls[0], last = controls.at(-1), focused = document.activeElement;
      if (!first) { event.preventDefault(); dialog.focus({ preventScroll: true }); }
      else if (event.shiftKey && (focused === first || !controls.includes(focused))) { event.preventDefault(); last.focus({ preventScroll: true }); }
      else if (!event.shiftKey && (focused === last || !controls.includes(focused))) { event.preventDefault(); first.focus({ preventScroll: true }); }
    }
  }, { capture: true });
  const deviceStore = CopyNotesDeviceStorage.create(noteStorage, storageWarning);
  const noteOrder = CopyNotesReorder.createOrderStore(localStorage, storageWarning);
  const deviceCategoryState = readCategoryCache('device');
  let deviceCategories = deviceCategoryState.categories;
  let deviceSelectedCategoryId = 'other';
  writeCategoryCache('device', '', { categories: deviceCategories, selectedCategoryId: 'other' });
  let deviceNotes = deviceStore.load();
  let sharedNotes = [];
  let activeTab = 'device';
  let roomId = null;
  let authenticated = false;
  let busy = true;
  let cloudMessage = '';
  let cloudTab = 'shared';
  const cloudStates = {
    shared: { authenticated: false, roomId: null, notes: [], message: '', categories: defaultCategories(), categoriesDirty: false, categoriesMutationId: null, selectedCategoryId: 'other' },
    group: { authenticated: false, roomId: null, notes: [], message: '', categories: defaultCategories(), categoriesDirty: false, categoriesMutationId: null, selectedCategoryId: 'other' },
  };
  function loadCloudCategoryCache(workspace, state, resetSelection = false) {
    if (!state.roomId) return;
    const cached = readCategoryCache(workspace, state.roomId);
    state.categories = cached.categories; state.categoriesDirty = cached.dirty;
    state.categoriesMutationId = cached.mutationId;
    state.selectedCategoryId = resetSelection ? 'other' : cached.selectedCategoryId;
    if (resetSelection) writeCategoryCache(workspace, state.roomId, state);
  }
  function currentCategories() { return activeTab === 'device' ? deviceCategories : cloudStates[cloudTab].categories; }
  function currentCategoryId() {
    const value = activeTab === 'device' ? deviceSelectedCategoryId : cloudStates[cloudTab].selectedCategoryId;
    return currentCategories().some(category => category.id === value) ? value : 'other';
  }
  function setCurrentCategoryId(value) {
    const id = currentCategories().some(category => category.id === value) ? value : 'other';
    if (activeTab === 'device') {
      deviceSelectedCategoryId = id;
      writeCategoryCache('device', '', { categories: deviceCategories, selectedCategoryId: id });
    } else {
      const state = cloudStates[cloudTab]; state.selectedCategoryId = id;
      if (state.roomId) writeCategoryCache(cloudTab, state.roomId, state);
    }
  }
  function filterNotesByCategory() {
    const selected = currentCategoryId();
    for (const row of list.children) row.hidden = (row.dataset.categoryId || 'other') !== selected;
  }
  function rememberCloud() {
    cloudStates[cloudTab] = { ...cloudStates[cloudTab], authenticated, roomId, notes: sharedNotes, message: cloudMessage };
  }
  function selectCloud(workspace) {
    rememberCloud();
    cloudTab = workspace;
    const state = cloudStates[workspace];
    authenticated = state.authenticated; roomId = state.roomId;
    sharedNotes = state.notes; cloudMessage = state.message;
  }
  const inFlightIds = new Set();
  const videoUploads = new Map();
  const uploadKey = (workspace, room, reference) => workspace + ':' + room + ':' + reference;
  const composingInputs = new Set();
  const idleWaiters = new Set();
  let removingCount = 0;
  let preparingImages = 0;
  let backgroundSync = false;
  const touch = CopyNotesTouch.attach(list, {
    onDelete: (row, swipe) => deleteNote(row, swipe), onIdle: releaseIdle,
    blocked: () => removingCount > 0 || reorder.active,
    selectionActive: row => {
      const input = row.querySelector('textarea');
      return composingInputs.has(input) || document.activeElement === input && input.selectionStart !== input.selectionEnd;
    },
  });
  function orderWorkspace(tab = activeTab) { return tab === 'device' ? 'device' : 'shared.' + roomId; }
  const reorder = CopyNotesReorder.attach(list, notesScroller, {
    onStart: () => { touch.cancel(); closeMenu(); },
    onChange: (row, index) => {
      noteOrder.save(orderWorkspace(), Array.from(list.children, item => item.dataset.noteId));
      labelNotes(); saveNotes();
      autoSync.changed();
      announce(`メモを${index + 1}番目に移動しました`);
    },
    onIdle: releaseIdle,
    blocked: () => removingCount > 0 || composingInputs.size > 0 || preparingImages > 0 || touch.active || busy && !backgroundSync,
  });
  const autoSync = CopyNotesAutoSync.create({
    run: syncWorkspaces,
    enabled: () => document.visibilityState !== 'hidden' && navigator.onLine !== false
      && (authenticated && activeTab !== 'device' || hasPendingCloud()),
    ready: () => !busy && !interactionActive(),
    hasChanges: hasPendingCloud,
  });

  function pendingOperations(notes = sharedNotes) {
    return sharing.operations(notes.filter(note => note.version || note.deleted || note.pendingMutationId || !CopyNotesImages.isBlank(note)));
  }
  function pendingOrder() { return roomId ? noteOrder.pending(orderWorkspace('shared')) : null; }
  function hasPendingCloud() {
    rememberCloud();
    return Object.values(cloudStates).some(state => state.authenticated &&
      (state.categoriesDirty || pendingOperations(state.notes).length || noteOrder.pending('shared.' + state.roomId)));
  }
  async function syncWorkspaces() {
    const selected = cloudTab;
    let success = true;
    if (authenticated) success = await cloudAction(true, false, true);
    const other = selected === 'shared' ? 'group' : 'shared';
    const state = cloudStates[other];
    if (state.authenticated && (state.categoriesDirty || pendingOperations(state.notes).length || noteOrder.pending('shared.' + state.roomId))) {
      const result = await cloudAction(true, false, true, other);
      success = result !== false && success;
    }
    return success;
  }
  function interactionActive() { return preparingImages > 0 || composingInputs.size > 0 || touch.active || reorder.active || removingCount > 0 || categoryDialog.open || deleteCategoryDialog.open; }
  function releaseIdle() {
    // compositionend can precede the final input event; merge after both.
    setTimeout(() => {
      if (interactionActive()) return;
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }, 0);
  }
  function waitForIdle() {
    return interactionActive() ? new Promise(resolve => idleWaiters.add(resolve)) : Promise.resolve();
  }

  function announce(message) {
    clearTimeout(statusTimer);
    status.textContent = message;
    status.setAttribute("data-visible", "");
    statusTimer = setTimeout(() => {
      status.removeAttribute("data-visible");
      status.textContent = "";
    }, 2400);
  }

  function storageWarning() {
    if (storageWarningShown) return;
    storageWarningShown = true;
    announce("このブラウザでは入力内容を保存できません");
  }

  function persistDevice(notes) {
    const merged = deviceStore.save(notes);
    deviceNotes = noteOrder.apply(merged.notes, orderWorkspace('device'));
    if (activeTab === 'device' && (notes.length !== deviceNotes.length || notes.some((note, index) =>
      note.id !== deviceNotes[index].id || !CopyNotesImages.equalNote(note, deviceNotes[index])))) renderNotes(true, merged.preserved);
  }

  async function refreshDeviceNotes() {
    await attachmentStorage?.refresh();
    await waitForIdle();
    if (activeTab === 'device') saveNotes();
    else persistDevice(deviceNotes);
  }

  function persistShared(notes = sharedNotes, room = roomId) {
    if (!room) return;
    try {
      if (attachmentStorage) attachmentStorage.setNotes('copynotes.shared.v4.' + room, notes);
      else noteStorage.setItem('copynotes.shared.v4.' + room, JSON.stringify(notes));
    }
    catch { storageWarning(); }
  }

  function readShared() {
    try {
      const parse = key => attachmentStorage ? attachmentStorage.getNotes(key) : JSON.parse(noteStorage.getItem(key) || 'null');
      const value = parse('copynotes.shared.v4.' + roomId) ?? parse('copynotes.shared.v3.' + roomId) ?? parse('copynotes.shared.v2.' + roomId) ?? parse('copynotes.shared.v1.' + roomId) ?? [];
      if (Array.isArray(value) && value.every(note => note && typeof note.id === 'string' && typeof note.text === 'string' && CopyNotesImages.valid(note.images, 3) && Number.isSafeInteger(note.version) && typeof note.dirty === 'boolean')) {
        const compacted = sharing.compactBlank(sharing.normalizeLegacy(value));
        try {
          if (attachmentStorage) attachmentStorage.setNotes('copynotes.shared.v4.' + roomId, compacted);
          else noteStorage.setItem('copynotes.shared.v4.' + roomId, JSON.stringify(compacted));
        } catch { storageWarning(); }
        return compacted;
      }
    } catch { storageWarning(); }
    return [];
  }

  function saveNotes() {
    if (activeTab === 'device') {
      persistDevice(Array.from(list.querySelectorAll('.note-row:not(.is-removing)'), row => ({
        id: row.dataset.noteId, text: row.querySelector('textarea').value, images: [...row.noteImages], categoryId: row.dataset.categoryId || 'other',
      })));
    } else if (authenticated) {
      const visible = new Map(Array.from(list.children).filter(row => !row.classList.contains('is-removing')).map(row => [row.dataset.noteId, { text: row.querySelector('textarea').value, images: row.noteImages, categoryId: row.dataset.categoryId || 'other' }]));
      sharedNotes = sharedNotes.filter(note => {
        if (visible.has(note.id)) sharing.update(note, visible.get(note.id).text, inFlightIds.has(note.id) || Boolean(note.pendingMutationId), visible.get(note.id).images, visible.get(note.id).categoryId);
        else if (!note.deleted) {
          if (note.version === 0 && !inFlightIds.has(note.id) && !note.pendingMutationId) return false;
          sharing.remove(note);
        }
        return true;
      });
      persistShared();
      cloudMessage = '';
    }
    updateWorkspace();
  }

  function compactNotes() {
    saveNotes();
    persistDevice(deviceNotes.filter(note => !CopyNotesImages.isBlank(note)));
    if (authenticated) {
      sharedNotes = sharing.compactBlank(sharedNotes, inFlightIds);
      persistShared();
    }
    const kept = new Set(sharedNotes.filter(note => !note.deleted).map(note => note.id));
    for (const row of Array.from(list.children)) {
      if (activeTab === 'device' ? sharing.isBlank(row.querySelector('textarea').value, row.noteImages) : !kept.has(row.dataset.noteId)) { releaseVideo(row); row.remove(); }
    }
    if (menuRow && !menuRow.isConnected) closeMenu();
    cancelPress();
    labelNotes();
    updateWorkspace();
  }

  function updateWorkspace() {
    const shared = activeTab !== 'device';
    const workspaceLabel = cloudTab === 'group' ? 'グループ' : '共有';
    updateCategoryBar();
    updateImageButtons();
    for (const row of list.children) updateVideoStatus(row);
    document.querySelector('.workspace-tabs').dataset.active = activeTab;
    if (workspaceTabBar) workspaceTabBar.update(activeTab, busy);
    else {
      for (const [name, tab] of [['device', deviceTab], ['shared', sharedTab], ['group', groupTab]]) {
        tab.setAttribute('aria-selected', String(activeTab === name));
        tab.tabIndex = activeTab === name ? 0 : -1;
      }
      tabMotion?.sync();
    }
    document.querySelector('#notesPanel').setAttribute('aria-labelledby', activeTab + 'Tab');
    const accountLabel = authenticated ? 'ログイン中' : 'ログイン';
    if (accountButton.textContent !== accountLabel) accountButton.textContent = accountLabel;
    accountButton.disabled = busy || !shared;
    accountButton.setAttribute('aria-busy', String(busy && shared));
    accountButton.title = !shared ? '共有・グループタブでログイン・ログアウトできます' : authenticated ? workspaceLabel + 'からログアウト' : 'ログイン';
    refreshButton.disabled = busy || !shared || !authenticated;
    refreshButton.setAttribute('aria-busy', String(busy && shared && authenticated));
    refreshButton.title = !shared ? '共有・グループタブで更新できます' : authenticated ? workspaceLabel + 'の内容を取得して空白の入力欄を整理' : 'ログイン後に更新できます';
    syncButton.disabled = busy || !shared || !authenticated;
    syncButton.title = !shared ? '共有・グループタブで同期できます' : authenticated ? workspaceLabel + 'タブの変更を送信' : 'ログイン後に同期できます';
    syncButton.setAttribute('aria-busy', String(busy && shared && authenticated));
    addButton.disabled = shared && !authenticated;
    addButton.hidden = shared && !authenticated;
    if (!workspaceTabBar) {
      sharedTab.disabled = busy;
      groupTab.disabled = busy;
    }
    loginSubmit.disabled = busy || !shared;
    logoutButton.disabled = busy || !shared;
    document.querySelector('#sharingLoginButton').disabled = busy || !shared;
    closeLogin.disabled = busy;
    logoutButton.hidden = !authenticated;
    loginFields.hidden = authenticated;
    loginNumber.disabled = authenticated;
    loginSubmit.hidden = authenticated;
    loginDialog.dataset.mode = authenticated ? 'logout' : 'login';
    loginTitle.textContent = authenticated ? workspaceLabel + 'からログアウト' : 'ログイン番号';
    loginHelp.textContent = authenticated
      ? 'ログアウトすると、' + workspaceLabel + 'メモの閲覧・編集には再度ログインが必要です。'
      : '通常番号は数字5桁、グループ番号はG＋数字4桁です。同じグループ番号を複数人で使えます。';
    sharingLogin.hidden = !shared || authenticated;
    document.querySelector('#sharingLoginHelp').textContent = cloudTab === 'group'
      ? '発行済みのグループ番号（G＋数字4桁）で、複数人とメモを共有できます。'
      : '発行済みのログイン番号で、メモを共有できます。';
    syncStatus.hidden = !shared;
    const pending = pendingOperations().length + Number(Boolean(pendingOrder())) + Number(Boolean(cloudStates[cloudTab].categoriesDirty));
    syncStatus.textContent = !authenticated
      ? (cloudTab === 'group' ? 'G＋数字4桁でグループにログイン' : '5桁の番号でログインして共有')
      : cloudMessage || (busy && !backgroundSync ? '接続中…' : pending ? '自動同期待ち ' + pending + '件' : '自動同期');
  }

  function updateCategoryBar() {
    const categories = currentCategories();
    const signature = JSON.stringify(categories.filter(category => category.id !== 'other'));
    if (categoryChoices.dataset.signature !== signature) {
      categoryChoices.replaceChildren();
      for (const category of categories.filter(item => item.id !== 'other')) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'category-button'; button.dataset.categoryId = category.id;
        button.textContent = category.name; button.setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-haspopup', 'true'); button.setAttribute('aria-controls', 'categoryActions'); button.setAttribute('aria-expanded', 'false');
        categoryChoices.append(button);
      }
      categoryChoices.dataset.signature = signature;
    }
    const selected = currentCategoryId();
    for (const button of categoryChoices.children) button.setAttribute('aria-pressed', String(button.dataset.categoryId === selected));
    otherCategoryButton?.setAttribute('aria-pressed', String(selected === 'other'));
    addCategoryButton.disabled = busy || activeTab !== 'device' && !authenticated || categories.length >= 100;
    addCategoryButton.title = categories.length >= 100 ? '小タブは100個までです' : '小タブを追加';
    if (activeTab !== 'device' && !authenticated) closeCategoryActions();
  }

  function closeCategoryActions() {
    categoryActions.hidden = true;
    delete categoryActions.dataset.categoryId;
    categoryChoices.querySelector('[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
  }

  function openCategoryActions(button) {
    const id = button?.dataset.categoryId;
    if (!id || id === 'other' || busy || activeTab !== 'device' && !authenticated) { closeCategoryActions(); return false; }
    closeCategoryActions();
    categoryActions.dataset.categoryId = id;
    categoryActions.hidden = false;
    const barRect = categoryBar.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const menuWidth = categoryActions.getBoundingClientRect().width;
    const left = Math.max(0, Math.min(barRect.width - menuWidth,
      buttonRect.left - barRect.left + (buttonRect.width - menuWidth) / 2));
    categoryActions.style.left = `${left}px`;
    button.setAttribute('aria-expanded', 'true');
    return true;
  }

  function updateCategories(categories, { select = null, deletedId = null } = {}) {
    const normalized = normalizeCategories(categories);
    if (activeTab === 'device') {
      deviceCategories = normalized;
      writeCategoryCache('device', '', { categories: deviceCategories, selectedCategoryId: select || deviceSelectedCategoryId });
    } else {
      const state = cloudStates[cloudTab];
      state.categories = normalized;
      state.categoriesDirty = true;
      state.categoriesMutationId = crypto.randomUUID();
      if (state.roomId) writeCategoryCache(cloudTab, state.roomId, state);
    }
    if (select) setCurrentCategoryId(select);
    if (deletedId) {
      const models = activeTab === 'device' ? deviceNotes : sharedNotes;
      for (const note of models) {
        if (note.deleted || (note.categoryId || 'other') !== deletedId) continue;
        if (activeTab === 'device') note.categoryId = 'other';
        else sharing.update(note, note.text, false, note.images, 'other');
      }
      if (activeTab === 'device') persistDevice(deviceNotes);
      else { persistShared(); autoSync.changed(); }
    }
    closeCategoryActions();
    updateCategoryBar();
    filterNotesByCategory();
  }

  function createCategory() {
    if (addCategoryButton.disabled) return;
    openCategoryNameDialog();
  }

  let editingCategoryId = null;
  function openCategoryNameDialog(categoryId = null, returnTarget = addCategoryButton) {
    if (busy || activeTab !== 'device' && !authenticated) return;
    const category = categoryId ? currentCategories().find(item => item.id === categoryId) : null;
    if (categoryId && (!category || category.id === 'other')) return;
    editingCategoryId = category?.id || null;
    categoryTitle.textContent = category ? '小タブ名を変更' : '小タブを追加';
    categoryNameInput.value = category?.name || '';
    categoryNameError.textContent = '';
    closeCategoryActions();
    openModal(categoryDialog, { focusTarget: categoryNameInput, returnTarget });
  }

  function saveCategoryName(event) {
    event.preventDefault();
    if (busy) return;
    const name = categoryNameInput.value.trim();
    if (!name || Array.from(name).length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
      categoryNameError.textContent = '小タブ名は1〜40文字で入力してください';
      categoryNameInput.focus({ preventScroll: true }); return;
    }
    if (currentCategories().some(item => item.id !== editingCategoryId && item.name.toLocaleLowerCase('ja') === name.toLocaleLowerCase('ja'))) {
      categoryNameError.textContent = '同じ名前の小タブがあります';
      categoryNameInput.focus({ preventScroll: true }); return;
    }
    let targetId = editingCategoryId;
    if (editingCategoryId) {
      const current = currentCategories().find(item => item.id === editingCategoryId);
      if (current?.name !== name) updateCategories(currentCategories().map(item => item.id === editingCategoryId ? { ...item, name } : item));
    } else {
      const category = { id: crypto.randomUUID(), name };
      targetId = category.id;
      updateCategories([category, ...currentCategories()], { select: category.id });
    }
    if (activeTab !== 'device') autoSync.changed();
    const focusTarget = Array.from(categoryChoices.children).find(button => button.dataset.categoryId === targetId) || addCategoryButton;
    returnFocus.set(categoryDialog, focusTarget);
    categoryDialog.close();
  }

  function renameCurrentCategory() {
    const id = categoryActions.dataset.categoryId;
    const category = currentCategories().find(item => item.id === id);
    if (!category || category.id === 'other' || busy) return;
    const source = Array.from(categoryChoices.children).find(button => button.dataset.categoryId === id);
    openCategoryNameDialog(id, source);
  }

  let deletingCategoryId = null;
  function deleteCurrentCategory() {
    const id = categoryActions.dataset.categoryId;
    const category = currentCategories().find(item => item.id === id);
    if (!category || category.id === 'other' || busy) return;
    deletingCategoryId = id;
    deleteCategoryHelp.textContent = `「${category.name}」を削除しますか？中のメモは「その他」に移動します。`;
    const source = Array.from(categoryChoices.children).find(button => button.dataset.categoryId === id);
    closeCategoryActions();
    openModal(deleteCategoryDialog, { focusTarget: cancelDeleteCategoryButton, returnTarget: source || otherCategoryButton });
  }

  function confirmDeleteCurrentCategory() {
    const id = deletingCategoryId;
    const category = currentCategories().find(item => item.id === id);
    if (!category || category.id === 'other' || busy) { deleteCategoryDialog.close(); return; }
    saveNotes();
    updateCategories(currentCategories().filter(item => item.id !== id), { select: 'other', deletedId: id });
    renderNotes();
    returnFocus.set(deleteCategoryDialog, otherCategoryButton);
    deleteCategoryDialog.close();
    if (activeTab !== 'device') autoSync.changed();
  }

  let categoryPressTimer = 0;
  let suppressCategoryClick = false;
  let categoryPressOrigin = null;
  categoryBar.addEventListener('pointerdown', event => {
    const button = event.target.closest('.category-button');
    if (!button || event.pointerType === 'mouse' || event.button !== 0) return;
    clearTimeout(categoryPressTimer);
    categoryPressOrigin = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    categoryPressTimer = setTimeout(() => {
      if (openCategoryActions(button)) {
        suppressCategoryClick = true;
        setTimeout(() => { suppressCategoryClick = false; }, 1000);
      }
    }, 650);
  });
  categoryBar.addEventListener('pointermove', event => {
    if (!categoryPressOrigin || categoryPressOrigin.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - categoryPressOrigin.x, event.clientY - categoryPressOrigin.y) > 8) {
      clearTimeout(categoryPressTimer); categoryPressOrigin = null;
    }
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) categoryBar.addEventListener(type, () => {
    clearTimeout(categoryPressTimer); categoryPressOrigin = null;
  });
  let categoryScrollPointer = null;
  let categoryDragFrame = 0, categoryMomentumFrame = 0;
  const clampCategoryScroll = value => Math.max(0, Math.min(categoryChoices.scrollWidth - categoryChoices.clientWidth, value));
  function paintCategoryDrag() {
    categoryDragFrame = 0;
    if (!categoryScrollPointer?.moved) return;
    categoryChoices.scrollLeft = clampCategoryScroll(categoryScrollPointer.scrollLeft - (categoryScrollPointer.pendingX - categoryScrollPointer.x));
  }
  function stopCategoryMomentum() {
    if (categoryMomentumFrame) cancelAnimationFrame(categoryMomentumFrame);
    categoryMomentumFrame = 0;
  }
  function startCategoryMomentum(velocity) {
    let speed = velocity * 1000;
    if (Math.abs(speed) < 90) return;
    let previousTime = performance.now();
    const step = time => {
      categoryMomentumFrame = 0;
      const dt = Math.min((time - previousTime) / 1000 || 1 / 60, .032);
      previousTime = time;
      const current = categoryChoices.scrollLeft;
      const limit = categoryChoices.scrollWidth - categoryChoices.clientWidth;
      const next = Math.max(0, Math.min(limit, current + speed * dt));
      categoryChoices.scrollLeft = next;
      speed *= Math.exp(-5.2 * dt);
      if (next === current || Math.abs(speed) < 18) return;
      categoryMomentumFrame = requestAnimationFrame(step);
    };
    categoryMomentumFrame = requestAnimationFrame(step);
  }
  categoryChoices.addEventListener('pointerdown', event => {
    if (!event.isPrimary || !['mouse', 'pen', 'touch'].includes(event.pointerType)
      || event.pointerType !== 'touch' && event.button !== 0
      || categoryChoices.scrollWidth <= categoryChoices.clientWidth) return;
    stopCategoryMomentum();
    categoryScrollPointer = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      lastX: event.clientX, lastTime: event.timeStamp, pendingX: event.clientX,
      scrollLeft: categoryChoices.scrollLeft, velocity: 0, pointerType: event.pointerType, moved: false };
  });
  categoryChoices.addEventListener('pointermove', event => {
    if (!categoryScrollPointer || categoryScrollPointer.pointerId !== event.pointerId) return;
    const samples = event.getCoalescedEvents?.() || [event];
    const latest = samples[samples.length - 1] || event;
    const distance = latest.clientX - categoryScrollPointer.x;
    const verticalDistance = latest.clientY - categoryScrollPointer.y;
    if (!categoryScrollPointer.moved && Math.hypot(distance, verticalDistance) < 6) return;
    if (!categoryScrollPointer.moved && Math.abs(verticalDistance) > Math.abs(distance) * 1.2) {
      categoryScrollPointer = null;
      return;
    }
    if (!categoryScrollPointer.moved) {
      categoryScrollPointer.moved = true;
      categoryChoices.classList.add('is-pointer-dragging');
      const captureTarget = event.target.closest?.('.category-button') || categoryChoices;
      categoryScrollPointer.captureTarget = captureTarget;
      try { captureTarget.setPointerCapture?.(event.pointerId); } catch {}
      clearTimeout(categoryPressTimer);
    }
    for (const sample of samples) {
      const elapsed = sample.timeStamp - categoryScrollPointer.lastTime;
      if (elapsed > 0) {
        const instantVelocity = -(sample.clientX - categoryScrollPointer.lastX) / elapsed;
        categoryScrollPointer.velocity = Math.max(-2.4, Math.min(2.4, categoryScrollPointer.velocity * .6 + instantVelocity * .4));
      }
      categoryScrollPointer.lastX = sample.clientX;
      categoryScrollPointer.lastTime = sample.timeStamp;
    }
    categoryScrollPointer.pendingX = latest.clientX;
    event.preventDefault();
    if (!categoryDragFrame) categoryDragFrame = requestAnimationFrame(paintCategoryDrag);
  });
  const finishCategoryScroll = (event, allowMomentum = false) => {
    if (!categoryScrollPointer || categoryScrollPointer.pointerId !== event.pointerId) return;
    const completed = categoryScrollPointer;
    if (completed.moved) {
      if (categoryDragFrame) cancelAnimationFrame(categoryDragFrame);
      paintCategoryDrag();
      suppressCategoryClick = true;
      setTimeout(() => { suppressCategoryClick = false; }, 1000);
    }
    categoryScrollPointer = null;
    categoryChoices.classList.remove('is-pointer-dragging');
    if (allowMomentum && completed.moved && completed.pointerType === 'touch') startCategoryMomentum(completed.velocity);
  };
  categoryChoices.addEventListener('pointerup', event => finishCategoryScroll(event, true));
  categoryChoices.addEventListener('pointercancel', event => finishCategoryScroll(event));
  categoryChoices.addEventListener('lostpointercapture', event => {
    if (categoryScrollPointer?.pointerId === event.pointerId && categoryScrollPointer.captureTarget === event.target) {
      finishCategoryScroll(event);
    }
  });
  categoryChoices.addEventListener('click', event => {
    if (!suppressCategoryClick) return;
    event.preventDefault(); event.stopImmediatePropagation(); suppressCategoryClick = false;
  });
  categoryChoices.addEventListener('wheel', event => {
    if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      || categoryChoices.scrollWidth <= categoryChoices.clientWidth) return;
    stopCategoryMomentum();
    const unit = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? categoryChoices.clientWidth : 1;
    const current = categoryChoices.scrollLeft;
    const limit = categoryChoices.scrollWidth - categoryChoices.clientWidth;
    const next = Math.max(0, Math.min(limit, current + event.deltaY * unit * 1.6));
    if (next === current) return;
    event.preventDefault(); categoryChoices.scrollLeft = next;
  }, { passive: false });
  categoryBar.addEventListener('click', event => {
    const action = event.target.closest('#renameCategory, #deleteCategory');
    if (action) { action.id === 'renameCategory' ? renameCurrentCategory() : deleteCurrentCategory(); return; }
    const button = event.target.closest('.category-button');
    if (button) {
      if (suppressCategoryClick) { event.preventDefault(); event.stopPropagation(); suppressCategoryClick = false; return; }
      setCurrentCategoryId(button.dataset.categoryId); closeCategoryActions();
      updateCategoryBar(); filterNotesByCategory();
    }
  });
  categoryBar.addEventListener('dblclick', event => {
    const button = event.target.closest('.category-button');
    if (!button) return;
    event.preventDefault(); openCategoryActions(button);
  });
  categoryBar.addEventListener('contextmenu', event => {
    const button = event.target.closest('.category-button');
    if (!button) return;
    event.preventDefault(); openCategoryActions(button);
  });
  categoryBar.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const button = event.target.closest('.category-button');
    if (button) { event.preventDefault(); openCategoryActions(button); }
  });
  addCategoryButton.addEventListener('click', createCategory);
  document.addEventListener('pointerdown', event => { if (!categoryBar.contains(event.target)) closeCategoryActions(); }, true);

  function renderNotes(restoreFocus = false, preserved = []) {
    reorder.cancel();
    const focused = restoreFocus && document.activeElement?.matches('textarea') && list.contains(document.activeElement) ? document.activeElement : null;
    for (const [previousId, nextId] of preserved) {
      const row = Array.from(list.children).find(item => item.dataset.noteId === previousId);
      if (row) row.dataset.noteId = nextId;
    }
    const focusId = focused?.closest('.note-row')?.dataset.noteId;
    const selection = focused ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    const focusedTop = focused?.getBoundingClientRect().top;
    const scroller = document.querySelector('.notes-scroll');
    const scrollTop = scroller.scrollTop;
    cancelPress(); closeMenu();
    if (restoreFocus && (activeTab === 'device' || authenticated)) {
      const existing = new Map(Array.from(list.children, row => [row.dataset.noteId, row]));
      const visible = noteOrder.apply(activeTab === 'device' ? deviceNotes : sharedNotes.filter(note => !note.deleted), orderWorkspace());
      visible.forEach((note, index) => {
        let row = existing.get(note.id);
        existing.delete(note.id);
        if (!row) row = addNote(note.text, note);
        row.dataset.categoryId = note.categoryId || 'other';
        if (!CopyNotesImages.equal(row.noteImages, note.images)) {
          row.noteImages = [...(note.images || [])];
          renderImages(row);
        }
        const input = row.querySelector('textarea');
        if (input.value !== note.text) {
          input.value = note.text;
          updateNoteState(row);
          row.querySelector('.copy-button').removeAttribute('data-copied');
          highlight(input); resize(input);
        }
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
      });
      existing.forEach(row => { if (!row.classList.contains('is-removing')) { releaseVideo(row); row.remove(); } });
    } else {
      for (const row of list.children) { releaseVideo(row); row.getAnimations?.().forEach(animation => animation.cancel()); }
      list.replaceChildren();
      if (activeTab === 'device') noteOrder.apply(deviceNotes, orderWorkspace()).forEach(note => addNote(note.text, note));
      else if (authenticated) noteOrder.apply(sharedNotes.filter(note => !note.deleted), orderWorkspace()).forEach(note => addNote(note.text, note));
    }
    labelNotes();
    filterNotesByCategory();
    updateWorkspace();
    if (focusId) {
      const row = Array.from(list.children).find(row => row.dataset.noteId === focusId);
      const input = row?.querySelector('textarea');
      if (input) {
        if (document.activeElement !== input) input.focus({ preventScroll: true });
        input.setSelectionRange(...selection);
      }
    }
    if (restoreFocus) {
      scroller.scrollTop = scrollTop;
      if (focused?.isConnected) scroller.scrollTop += focused.getBoundingClientRect().top - focusedTop;
    }
    scheduleResizeNotes();
  }

  function setTab(tab) {
    if (tab === activeTab) return;
    if (tab !== 'device' && busy) return;
    reorder.cancel();
    saveNotes();
    if (tab !== 'device' && tab !== cloudTab) selectCloud(tab);
    if (tab !== 'device') loadCloudCategoryCache(tab, cloudStates[tab]);
    activeTab = tab;
    renderNotes();
    autoSync.refresh();
  }

  function openLogin() {
    if (busy || activeTab === 'device') return;
    loginError.textContent = '';
    loginNumber.value = '';
    openModal(loginDialog);
  }

  function resetAuthentication() {
    authenticated = false; roomId = null; sharedNotes = [];
    rememberCloud();
    if (activeTab !== 'device') renderNotes();
  }

  async function request(path, method = 'GET', body, workspace = cloudTab) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const endpoint = crossOriginApi ? apiBase + '/api/' + path : new URL('api/' + path, document.baseURI).href;
      const requestRoom = workspace === cloudTab ? roomId : cloudStates[workspace].roomId;
      const response = await fetch(endpoint, {
        method, credentials: crossOriginApi ? 'omit' : 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-CopyNotes-Workspace': workspace,
          ...(requestRoom && (path === 'notes' || path === 'categories' || path === 'note-order' || path.startsWith('images') || path === 'auth' && method === 'DELETE') ? { 'X-CopyNotes-Room': requestRoom } : {}),
          ...(crossOriginApi && apiSessions[workspace] ? { Authorization: 'Bearer ' + apiSessions[workspace] } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('共有機能に接続できませんでした');
      const data = await response.json();
      if (crossOriginApi && (response.status === 401 || path === 'auth' && data.authenticated === false)) {
        apiSessions[workspace] = '';
        if (persistApiSession) try { sessionStorage.removeItem(sessionKey(workspace)); } catch { /* Storage can be blocked. */ }
      }
      if (!response.ok) {
        const error = new Error(data.error || '共有機能に接続できませんでした');
        error.status = response.status;
        throw error;
      }
      if (crossOriginApi && path === 'auth' && data.sessionToken) {
        const targetWorkspace = data.workspace || workspace;
        apiSessions[targetWorkspace] = data.sessionToken;
        if (persistApiSession && Number.isFinite(data.expiresIn) && data.expiresIn > 0) try {
          sessionStorage.setItem(sessionKey(targetWorkspace), JSON.stringify({ token: data.sessionToken, expiresAt: Date.now() + data.expiresIn * 1000 }));
        } catch { /* Keep the valid in-memory session if persistence fails. */ }
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError' || error instanceof TypeError) throw new Error('通信できませんでした。変更はこの端末に保存されています');
      throw error;
    } finally { clearTimeout(timer); }
  }

  async function cloudAction(synchronize, compactRemoteBlanks = false, automatic = false, workspace = cloudTab) {
    if (busy) return;
    saveNotes();
    rememberCloud();
    const state = cloudStates[workspace];
    if (!state.authenticated) return;
    const current = () => workspace === cloudTab;
    const expectedRoom = state.roomId;
    const transfer = imageTransfers[workspace];
    const orderKey = 'shared.' + expectedRoom;
    const send = (path, method, body) => request(path, method, body, workspace);
    const sentCategories = synchronize && state.categoriesDirty
      ? { categories: state.categories, mutationId: state.categoriesMutationId || crypto.randomUUID() } : null;
    if (sentCategories && !state.categoriesMutationId) state.categoriesMutationId = sentCategories.mutationId;
    const sent = synchronize ? sharing.batch(pendingOperations(state.notes)) : [];
    const sentVideos = sent.flatMap(note => (note.images || []).filter(CopyNotesVideos.referenceId));
    const sentOrder = synchronize ? noteOrder.pending(orderKey) : null;
    sent.forEach(note => inFlightIds.add(note.id));
    if (sent.length) {
      const byId = new Map(state.notes.map(note => [note.id, note]));
      sent.forEach(operation => { byId.get(operation.id).pendingMutationId ||= operation.mutationId; });
      persistShared(state.notes, expectedRoom);
    }
    busy = true;
    for (const reference of sentVideos) videoUploads.set(uploadKey(workspace, expectedRoom, reference), { phase: 'uploading' });
    backgroundSync = automatic;
    if (!automatic && current()) cloudMessage = synchronize ? '同期中…' : '更新中…';
    updateWorkspace();
    try {
      if (sentCategories) {
        const savedCategories = await send('categories', 'POST', sentCategories);
        if (state.categoriesMutationId === sentCategories.mutationId) {
          state.categories = normalizeCategories(savedCategories.categories);
          state.categoriesDirty = false; state.categoriesMutationId = null;
          writeCategoryCache(workspace, expectedRoom, state);
        }
      }
      const operations = await transfer.encode(sent, expectedRoom);
      const data = operations.length ? await send('notes', 'POST', { requestId: crypto.randomUUID(), operations }) : await send('notes');
      if (data.categories && !state.categoriesDirty) {
        state.categories = normalizeCategories(data.categories);
        if (!state.categories.some(category => category.id === state.selectedCategoryId)) state.selectedCategoryId = 'other';
        writeCategoryCache(workspace, expectedRoom, state);
      }
      if (sentOrder) data.noteOrder = (await send('note-order', 'POST', sentOrder)).noteOrder;
      data.notes = await transfer.decode(data.notes, expectedRoom);
      await attachmentStorage?.retain(data.notes);
      await waitForIdle();
      if (current() && (roomId !== expectedRoom || !authenticated)) return false;
      noteOrder.merge(orderKey, data.noteOrder, sentOrder);
      const merged = sharing.merge(current() ? sharedNotes : state.notes, data.notes, sent);
      for (const reference of sentVideos) videoUploads.delete(uploadKey(workspace, expectedRoom, reference));
      state.notes = merged.notes;
      const categoryIds = new Set(state.categories.map(category => category.id));
      for (const note of state.notes) {
        if (!note.deleted && !categoryIds.has(note.categoryId || 'other')) sharing.update(note, note.text, false, note.images, 'other');
      }
      if (compactRemoteBlanks) {
        const blankIds = new Set(data.notes.filter(note => !note.deleted && CopyNotesImages.isBlank(note)).map(note => note.id));
        state.notes = sharing.compactBlank(state.notes, inFlightIds, blankIds);
      }
      persistShared(state.notes, expectedRoom);
      writeCategoryCache(workspace, expectedRoom, state);
      state.message = merged.copies ? '同時編集した内容を、未同期の別メモとして残しました'
        : merged.deletions ? '他端末で更新されたメモの削除は見送りました' : '';
      cloudStates[workspace] = state;
      if (current()) {
        sharedNotes = state.notes; cloudMessage = state.message;
        if (activeTab !== 'device') renderNotes(true, merged.preserved);
      }
      if (!automatic || state.message) announce(state.message || (synchronize ? '同期しました' : '共有内容を更新しました'));
      return true;
    } catch (error) {
      for (const reference of sentVideos) videoUploads.set(uploadKey(workspace, expectedRoom, reference), { phase: 'error', message: error.message });
      state.message = error.message;
      if (current()) {
        cloudMessage = error.message;
        if (error.status === 401) resetAuthentication();
      } else if (error.status === 401) {
        state.authenticated = false; state.roomId = null; state.notes = [];
        cloudStates[workspace] = state;
      }
      announce(error.message);
      return false;
    } finally {
      inFlightIds.clear(); busy = false; backgroundSync = false; updateWorkspace();
      if (!automatic) autoSync.changed();
    }
  }

  async function bootstrap() {
    try {
      const auth = await request('auth');
      authenticated = auth.authenticated;
      roomId = auth.roomId || null;
      if (authenticated) {
        cloudStates.shared.roomId = roomId;
        loadCloudCategoryCache('shared', cloudStates.shared, true); sharedNotes = readShared();
      }
      rememberCloud();
      const group = await request('auth', 'GET', undefined, 'group');
      cloudStates.group = { ...cloudStates.group, authenticated: group.authenticated, roomId: group.roomId || null, notes: [], message: '' };
      if (group.authenticated) {
        loadCloudCategoryCache('group', cloudStates.group, true);
        const originalRoom = roomId;
        roomId = group.roomId;
        cloudStates.group.notes = readShared();
        roomId = originalRoom;
      }
    } catch (error) { cloudMessage = error.message; }
    finally { busy = false; updateWorkspace(); }
    if (authenticated) await cloudAction(false, true);
  }

  if (globalThis.CopyNotesTabBar?.mount) {
    workspaceTabBar = CopyNotesTabBar.mount(document.querySelector('#workspaceTabs'), {
      value: activeTab, busy, onValueChange: setTab,
    });
  } else {
    tabMotion = CopyNotesTabs.attach(document.querySelector('.workspace-tabs'), {
      onChange: index => setTab(['device', 'shared', 'group'][index]),
    });
  }
  accountButton.addEventListener('click', openLogin);
  document.querySelector('#sharingLoginButton').addEventListener('click', openLogin);
  closeLogin.addEventListener('click', () => loginDialog.close());
  loginDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  loginNumber.addEventListener('input', () => { loginNumber.value = loginNumber.value.toUpperCase(); loginError.textContent = ''; });
  closeCategoryDialog.addEventListener('click', () => categoryDialog.close());
  cancelCategoryDialog.addEventListener('click', () => categoryDialog.close());
  categoryForm.addEventListener('submit', saveCategoryName);
  categoryDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  categoryDialog.addEventListener('close', () => { editingCategoryId = null; categoryNameError.textContent = ''; autoSync.changed(); });
  closeDeleteCategoryDialog.addEventListener('click', () => deleteCategoryDialog.close());
  cancelDeleteCategoryButton.addEventListener('click', () => deleteCategoryDialog.close());
  confirmDeleteCategoryButton.addEventListener('click', confirmDeleteCurrentCategory);
  deleteCategoryDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  deleteCategoryDialog.addEventListener('close', () => { deletingCategoryId = null; deleteCategoryHelp.textContent = ''; autoSync.changed(); });
  refreshButton.addEventListener('click', async () => {
    if (activeTab === 'device' || refreshButton.disabled) return;
    const expectedTab = activeTab;
    await waitForIdle();
    if (activeTab !== expectedTab || refreshButton.disabled) return;
    compactNotes();
    scheduleResizeNotes();
    autoSync.changed();
    await cloudAction(false, true);
  });
  syncButton.addEventListener('click', () => { if (activeTab !== 'device') cloudAction(true); });
  colorTheme.value = CopyNotesTheme.get();
  CopyNotesTheme.subscribe(value => { colorTheme.value = value; });
  function applySelectedTheme() {
    if (colorTheme.value === CopyNotesTheme.get()) return;
    if (!CopyNotesTheme.set(colorTheme.value)) announce('このブラウザでは設定を保存できません');
  }
  colorTheme.addEventListener('input', applySelectedTheme);
  colorTheme.addEventListener('change', applySelectedTheme);
  settingsButton.addEventListener('click', () => {
    openModal(settingsDialog);
  });
  closeSettings.addEventListener('click', () => settingsDialog.close());
  function refreshDetection() {
    for (const [name, field] of detectionFields) {
      field.setAttribute('aria-checked', String(detection[name]));
      field.textContent = detection[name] ? 'ON' : 'OFF';
    }
    for (const input of list.querySelectorAll('textarea')) highlight(input);
    scheduleResizeNotes();
  }
  for (const [name, field] of detectionFields) field.addEventListener('click', () => {
    detection[name] = !detection[name];
    refreshDetection();
    try { localStorage.setItem(detectionKey, JSON.stringify(detection)); }
    catch { announce('このブラウザでは設定を保存できません'); }
  });
  refreshDetection();
  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || authenticated || activeTab === 'device') return;
    const code = loginNumber.value.toUpperCase();
    if (!/^(?:[0-9]{5}|G[0-9]{4})$/.test(code)) { loginError.textContent = '通常番号は数字5桁、グループ番号はG＋数字4桁で入力してください'; return; }
    busy = true; updateWorkspace();
    let success = false;
    try {
      const auth = await request('auth', 'POST', { code });
      saveNotes();
      const targetWorkspace = auth.workspace || (code.startsWith('G') ? 'group' : 'shared');
      if (targetWorkspace !== cloudTab) selectCloud(targetWorkspace);
      authenticated = true; roomId = auth.roomId;
      cloudStates[targetWorkspace].roomId = auth.roomId;
      loadCloudCategoryCache(targetWorkspace, cloudStates[targetWorkspace], true);
      sharedNotes = readShared();
      activeTab = targetWorkspace; cloudMessage = ''; loginNumber.value = '';
      rememberCloud();
      loginDialog.close(); renderNotes(); success = true;
    } catch (error) { loginError.textContent = error.message; }
    finally { busy = false; updateWorkspace(); }
    if (success) await cloudAction(false, true);
  });
  logoutButton.addEventListener('click', async () => {
    if (busy || activeTab === 'device') return;
    saveNotes(); busy = true; updateWorkspace();
    try {
      await request('auth', 'DELETE');
      authenticated = false; roomId = null; sharedNotes = []; cloudMessage = '';
      rememberCloud();
      activeTab = 'device'; loginDialog.close(); renderNotes(); announce('ログアウトしました');
    } catch (error) {
      if (error.status === 401) resetAuthentication();
      loginError.textContent = error.message;
    }
    finally { busy = false; updateWorkspace(); }
  });

  function resize(input) {
    if (!input.isConnected || !input.getClientRects().length || input.closest('.is-removing')) return;
    const scrollTop = notesScroller.scrollTop;
    const previousHeight = input.style.height;
    input.style.height = "auto";
    const height = input.scrollHeight;
    input.style.height = height > 0 ? `${Math.ceil(height) + 1}px` : previousHeight;
    input.scrollTop = 0;
    // Measuring at "auto" can temporarily shrink the list and clamp its scroll
    // position. Restore it after layout has the final height (also when typing).
    notesScroller.scrollTop = scrollTop;
  }

  function scheduleResizeNotes() {
    if (resizeFrame !== null) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      const scrollTop = notesScroller.scrollTop;
      list.querySelectorAll('textarea').forEach(resize);
      notesScroller.scrollTop = scrollTop;
    });
  }

  function cancelPress() {
    touch.cancel();
  }

  function closeMenu(restoreFocus = false) {
    const row = menuRow;
    menuRow = null;
    menu.hidden = true;
    row?.removeAttribute("data-menu-open");
    if (restoreFocus && row?.isConnected) row.querySelector("textarea").focus({ preventScroll: true });
  }

  function openMenu(row, x, y) {
    closeMenu();
    menuRow = row;
    row.setAttribute("data-menu-open", "");
    menu.hidden = false;
    menuPoint = { x, y };
    positionMenu();
    deleteButton.focus({ preventScroll: true });
  }

  function positionMenu() {
    if (menu.hidden) return;
    const { x, y } = menuPoint;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const width = viewport?.width || window.innerWidth;
    const height = viewport?.height || window.innerHeight;
    menu.style.left = `${Math.max(left + 8, Math.min(x, left + width - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(top + 8, Math.min(y, top + height - menu.offsetHeight - 8))}px`;
  }

  function labelNotes() {
    Array.from(list.children).forEach((row, index) => {
      row.querySelector("textarea").setAttribute("aria-label", `コピーするテキスト ${index + 1}`);
      row.querySelector(".copy-button").setAttribute("aria-label", `メモ ${index + 1} をコピー`);
      row.querySelector('.reorder-handle').setAttribute('aria-label', `メモ ${index + 1} を並べ替え（↑↓キーでも移動）`);
    });
  }

  async function deleteNote(row, swipe = false, restoreFocus = false) {
    if (!row?.isConnected || removingCount > 0 || reorder.active || row.classList.contains('is-removing')) return;
    const expectedTab = activeTab;
    const next = row.nextElementSibling || row.previousElementSibling;
    row.classList.add('is-removing');
    releaseVideo(row);
    removingCount++;
    closeMenu();
    saveNotes();
    autoSync.changed();
    try { await CopyNotesTouch.remove(row, swipe); }
    finally {
      removingCount--;
      releaseIdle();
      if (activeTab === expectedTab) {
        labelNotes();
        if (restoreFocus) (next?.isConnected ? next.querySelector('textarea') : addButton).focus({ preventScroll: true });
      }
      announce('削除しました');
    }
  }
  deleteButton.addEventListener('click', () => deleteNote(menuRow, false, true));

  list.addEventListener("contextmenu", event => {
    const row = event.target.closest(".note-row");
    if (!row) return;
    event.preventDefault();
    if (event.pointerType === "touch" || touch.recentTouch) return;
    const rect = row.getBoundingClientRect();
    openMenu(row, event.clientX || rect.left + 16, event.clientY || rect.bottom + 4);
  });

  list.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const row = event.target.closest(".note-row");
    if (!row) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    openMenu(row, rect.left + 16, rect.bottom + 4);
  });

  document.addEventListener("pointerdown", event => {
    if (!menu.hidden && !menu.contains(event.target)) closeMenu();
  }, true);
  document.addEventListener("keydown", event => {
    if (menu.hidden) return;
    if (event.key === "Escape") { event.preventDefault(); closeMenu(true); }
    else if (event.key === "Tab") closeMenu(true);
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      deleteButton.focus();
    }
  });
  function dismissMenu() { cancelPress(); closeMenu(); }
  window.addEventListener("scroll", dismissMenu, { capture: true, passive: true });
  function resizeMenu() { cancelPress(); positionMenu(); }
  window.addEventListener("resize", resizeMenu);
  window.addEventListener("blur", dismissMenu);
  window.visualViewport?.addEventListener("resize", resizeMenu);
  window.visualViewport?.addEventListener("scroll", resizeMenu);

  function highlight(input) {
    const row = input.closest(".note-row");
    const preview = row.querySelector(".note-highlight");
    const language = detection.code ? CopyNotesSyntax.detect(input.value) : null;
    input.autocapitalize = language ? "off" : "sentences";
    input.setAttribute("autocorrect", language ? "off" : "on");
    row.classList.toggle("is-code", Boolean(language));
    if (language) row.dataset.language = language;
    else delete row.dataset.language;
    const links = CopyNotesLinks.find(input.value, detection);
    row.classList.toggle("has-links", links.length > 0);
    preview.replaceChildren(CopyNotesLinks.render(document, input.value, CopyNotesSyntax.tokenize(input.value, language), links));
    updateLinkState(input);
  }

  function updateLinkState(input) {
    const row = input.closest(".note-row");
    const preview = row.querySelector(".note-highlight");
    const editing = document.activeElement === input;
    row.classList.toggle("is-editing", editing);
    preview.setAttribute("aria-hidden", String(editing || !row.classList.contains("has-links")));
    for (const link of preview.querySelectorAll("a")) link.tabIndex = editing ? -1 : 0;
  }

  function fallbackCopy(input, text) {
    const focused = document.activeElement;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const direction = input.selectionDirection;
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;font-size:16px";
    document.body.append(helper);
    let copied = false;
    try {
      helper.select();
      copied = document.execCommand("copy");
    } finally {
      helper.remove();
      focused?.focus({ preventScroll: true });
      input.setSelectionRange(start, end, direction);
    }
    if (!copied) throw new Error("Copy unavailable");
  }

  function rowContent(row) {
    return { text: row.querySelector('textarea').value, images: row.noteImages };
  }

  function updateNoteState(row) {
    const input = row.querySelector('textarea');
    const note = rowContent(row);
    const pending = Boolean(row.pendingAttachments);
    const attached = Boolean(note.images.length);
    const media = attached || Boolean(row.provisionalVideo);
    const moveFocus = media && document.activeElement === input;
    const button = row.querySelector('.copy-button');
    const video = Boolean(CopyNotesVideos.referenceId(note.images[0]));
    const unsupported = attached && (video || !CopyNotesImages.canCopy());
    button.disabled = !note.text.length && !attached || unsupported;
    button.removeAttribute('data-copied');
    button.title = video ? '動画はコピーできません。ダウンロードをご利用ください' : unsupported ? 'この形式・ブラウザではコピーできません。下のDLボタンをご利用ください' : 'コピー';
    button.setAttribute('aria-label', 'メモをコピー');
    const download = row.querySelector('.download-button');
    download.hidden = !attached;
    download.disabled = !attached;
    download.setAttribute('aria-label', video ? '動画をダウンロード' : '画像をダウンロード');
    row.classList.toggle('has-attachment', media);
    // Keep subsequent pastes in this memo when its text editor disappears.
    if (moveFocus) (button.disabled ? download : button).focus({ preventScroll: true });
    row.setAttribute('aria-busy', String(pending));
    input.readOnly = media || pending;
    input.placeholder = pending ? '読み込み中…' : 'テキストを入力…';
    const attachImage = row.querySelector('.attach-image');
    attachImage.hidden = note.text.length > 0 || media;
    attachImage.disabled = pending || note.text.length > 0 || media
      || imageNoteCount(row.dataset.categoryId || currentCategoryId()) >= CopyNotesImages.maxImageNotesPerCategory;
    row.querySelector('.image-count').textContent = `${row.noteImages.length}/${CopyNotesImages.maxImages}`;
  }

  function renderImages(row) {
    updateNoteState(row);
    releaseVideo(row);
    const gallery = row.querySelector('.note-images');
    gallery.replaceChildren();
    gallery.hidden = row.noteImages.length === 0 && !row.provisionalVideo;
    const sources = row.noteImages.length ? row.noteImages : row.provisionalVideo ? [null] : [];
    sources.forEach((src, index) => {
      const item = document.createElement('div'); item.className = 'note-image';
      if (src === null || CopyNotesVideos.referenceId(src)) {
        item.classList.add('note-video');
        const video = document.createElement('video');
        video.controls = src !== null; video.playsInline = true; video.preload = 'metadata';
        video.setAttribute('aria-label', '添付動画');
        item.append(video); gallery.append(item);
        const overlay = document.createElement('div'); overlay.className = 'video-upload-status';
        const spinner = document.createElement('span'); spinner.className = 'video-spinner'; spinner.setAttribute('aria-hidden', 'true');
        const retry = document.createElement('button'); retry.className = 'video-retry'; retry.type = 'button'; retry.textContent = '↻';
        retry.setAttribute('aria-label', '動画を再試行');
        retry.addEventListener('click', event => {
          event.preventDefault(); event.stopImmediatePropagation();
          if (row.pendingAttachments || busy) return;
          if (row.provisionalVideo) {
            const provisional = row.provisionalVideo; row.provisionalVideo = null;
            if (!attachImages(row, [provisional.file])) {
              row.provisionalVideo = provisional; renderImages(row); updateWorkspace();
            }
          } else {
            row.videoRetry = cloudAction(true, false, true, row.videoWorkspace);
          }
        });
        overlay.append(spinner, retry); item.append(overlay);
        updateVideoStatus(row);
        if (src === null) {
          if (row.provisionalVideo.file instanceof Blob) {
            row.videoUrl = URL.createObjectURL(row.provisionalVideo.file); video.src = row.videoUrl;
          }
          return;
        }
        CopyNotesVideos.get(src).then(record => {
          if (!record) throw new Error('動画が見つかりません。共有先を再読み込みしてください');
          if (!video.isConnected || row.noteImages[0] !== src) return;
          row.videoUrl = URL.createObjectURL(record.blob); video.src = row.videoUrl;
        }).catch(error => { if (video.isConnected) announce(error.message || '動画を読み込めませんでした'); });
        return;
      }
      const image = document.createElement('img');
      image.src = src; image.alt = `添付画像 ${index + 1}`; image.draggable = false;
      item.append(image); gallery.append(item);
    });
  }

  function updateVideoStatus(row) {
    const overlay = row.querySelector('.video-upload-status');
    if (!overlay) return;
    const state = row.provisionalVideo || videoUploads.get(uploadKey(row.videoWorkspace, row.videoRoom, row.noteImages[0]));
    const failed = state?.phase === 'error';
    overlay.hidden = !state;
    overlay.setAttribute('role', failed ? 'group' : 'status');
    overlay.setAttribute('aria-label', failed ? state.message || '動画を処理できませんでした' : row.provisionalVideo ? '動画を準備中' : '動画をアップロード中');
    overlay.querySelector('.video-spinner').hidden = failed;
    const retry = overlay.querySelector('.video-retry'); retry.hidden = !failed;
    retry.disabled = busy || Boolean(row.pendingAttachments);
    retry.title = (state?.message ? state.message + ' — ' : '') + '動画を再試行';
    row.setAttribute('aria-busy', String(Boolean(row.pendingAttachments) || Boolean(state && !failed)));
  }

  function releaseVideo(row) {
    const video = row.querySelector('video');
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    if (row.videoUrl) { URL.revokeObjectURL(row.videoUrl); row.videoUrl = null; }
  }

  function imageNoteCount(categoryId = currentCategoryId(), excludeId = null) {
    const ids = new Set();
    const matches = (sources, noteCategoryId) => sources?.length && !CopyNotesVideos.referenceId(sources[0])
      && (noteCategoryId || 'other') === categoryId;
    if (activeTab === 'device') {
      // Read the small metadata directly, including changes from another tab.
      try {
        const saved = JSON.parse(localStorage.getItem(CopyNotesDeviceStorage.key) || '[]');
        for (const note of saved) if (matches(note.images, note.categoryId)) ids.add(note.id);
      } catch { /* The normal persistence path reports storage failures. */ }
    }
    for (const note of activeTab === 'device' ? deviceNotes : sharedNotes) {
      if (!note.deleted && matches(note.images, note.categoryId)) ids.add(note.id);
    }
    for (const row of list.children) if (!row.classList.contains('is-removing') && matches(row.noteImages, row.dataset.categoryId)) ids.add(row.dataset.noteId);
    if (excludeId) ids.delete(excludeId);
    return ids.size;
  }

  function updateImageButtons() {
    for (const row of list.children) {
      const button = row.querySelector('.attach-image');
      const reached = imageNoteCount(row.dataset.categoryId || currentCategoryId()) >= CopyNotesImages.maxImageNotesPerCategory;
      button.disabled = reached || Boolean(row.pendingAttachments) || Boolean(row.provisionalVideo) || row.noteImages.length > 0 || row.querySelector('textarea').value.length > 0;
      button.title = reached ? 'この小タブの画像は5件までです' : '画像を追加（小タブごとに5件まで）';
      row.querySelector('.image-input').accept = 'image/*';
    }
  }

  function attachImages(row, files) {
    if (!files.length) return;
    if (row.provisionalVideo) { announce('この動画の処理完了を待つか、再試行してください'); return; }
    if (files.some(file => file.type.startsWith('video/'))) { announce('動画は添付できません'); return; }
    if (files.some(file => !file.type.startsWith('image/'))) { announce('画像のみ添付できます'); return; }
    const categoryId = row.dataset.categoryId || currentCategoryId();
    const categoryName = currentCategories().find(category => category.id === categoryId)?.name || 'その他';
    const blocked = () => rowContent(row).text.length > 0 || row.noteImages.length >= CopyNotesImages.maxImages
      || imageNoteCount(categoryId, row.dataset.noteId) >= CopyNotesImages.maxImageNotesPerCategory;
    const explain = () => announce(row.noteImages.length >= CopyNotesImages.maxImages ? '画像は1つのメモに1つまでです'
      : rowContent(row).text.length ? '文字と画像は別々のメモにしてください' : `「${categoryName}」には画像は5件までです`);
    if (blocked()) { explain(); return; }
    const tab = activeTab, attachmentRoom = roomId;
    preparingImages++;
    row.pendingAttachments = (row.pendingAttachments || 0) + 1;
    updateNoteState(row);
    row.attachmentQueue = (row.attachmentQueue || Promise.resolve()).then(async () => {
      let added = 0;
      for (const file of files) {
        if (!row.isConnected || activeTab !== tab || roomId !== attachmentRoom || row.classList.contains('is-removing')) break;
        if (blocked()) { explain(); break; }
        try {
          const prepared = await CopyNotesImages.prepare(file);
          if (attachmentStorage) await attachmentStorage.put(prepared);
          else if (CopyNotesImages.byteLength(prepared) > CopyNotesImages.inlineBytes) throw new Error('大きな画像の保存にはIndexedDBが使えるブラウザが必要です');
          const commit = async () => {
            await attachmentStorage?.refresh();
            if (!row.isConnected || activeTab !== tab || roomId !== attachmentRoom || row.classList.contains('is-removing')) return;
            if (blocked()) throw new Error(`「${categoryName}」には画像は5件までです`);
            row.provisionalVideo = null;
            row.noteImages.push(prepared);
            renderImages(row); saveNotes(); autoSync.changed(); added++;
          };
          if (tab === 'device' && navigator.locks) await navigator.locks.request('copynotes-device-attachments', commit);
          else await commit();
        } catch (error) {
          if (row.provisionalVideo) { row.provisionalVideo.phase = 'error'; row.provisionalVideo.message = error.message; updateVideoStatus(row); }
          announce(error.message || '添付内容を読み込めませんでした');
        }
      }
      if (added && files.length === added) announce('画像を追加しました');
    }).finally(() => {
      row.pendingAttachments--; updateNoteState(row); updateVideoStatus(row);
      preparingImages--; releaseIdle(); autoSync.changed();
    });
    return true;
  }

  function addNote(value = "", model = null) {
    const row = template.content.firstElementChild.cloneNode(true);
    const input = row.querySelector("textarea");
    const button = row.querySelector(".copy-button");
    const number = list.children.length + 1;
    if (activeTab !== 'device') {
      if (!model) { model = sharing.draft(value, [], currentCategoryId()); sharedNotes.push(model); }
      row.dataset.noteId = model.id;
    } else {
      if (!model) { model = CopyNotesDeviceStorage.draft(value, [], currentCategoryId()); deviceNotes.push(model); }
      row.dataset.noteId = model.id;
    }
    row.dataset.categoryId = model.categoryId || 'other';
    let copiedTimer;
    row.videoWorkspace = activeTab; row.videoRoom = roomId;
    if (activeTab !== 'device' && model.dirty) for (const reference of model.images || []) {
      const key = uploadKey(activeTab, roomId, reference);
      if (CopyNotesVideos.referenceId(reference) && !videoUploads.has(key)) videoUploads.set(key, { phase: 'uploading' });
    }
    input.value = value;
    row.noteImages = [...(model.images || [])];
    renderImages(row);
    // Capture before textarea paste handlers so image pastes never replace text.
    row.addEventListener('paste', event => {
      const reference = CopyNotesVideos.fromClipboard(event.clipboardData);
      if (reference) {
        event.preventDefault(); event.stopImmediatePropagation();
        announce('動画は添付できません'); return;
      }
      const files = CopyNotesImages.filesFrom(event.clipboardData);
      if (!files.length && !input.readOnly) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const videos = files.filter(file => file.type.startsWith('video/'));
      const images = files.filter(file => file.type.startsWith('image/'));
      if (videos.length) announce('動画は添付できません');
      if (images.length) attachImages(row, images);
      else if (!videos.length) announce('文字と画像は別々のメモにしてください');
    }, true);
    row.addEventListener('beforeinput', event => { if (input.readOnly) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);
    row.addEventListener('dragover', event => { if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault(); });
    row.addEventListener('drop', event => {
      const files = CopyNotesImages.filesFrom(event.dataTransfer);
      if (!files.length && !input.readOnly && !Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const videos = files.filter(file => file.type.startsWith('video/'));
      const images = files.filter(file => file.type.startsWith('image/'));
      if (videos.length) announce('動画は添付できません');
      if (images.length) attachImages(row, images);
    }, true);
    const fileInput = row.querySelector('.image-input');
    row.querySelector('.attach-image').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files); fileInput.value = '';
      if (files.length) attachImages(row, files);
    });
    input.addEventListener('input', () => { if (row.noteImages.length || row.provisionalVideo) input.value = ''; }, true);
    input.setAttribute("aria-haspopup", "menu");
    input.setAttribute("aria-controls", "noteMenu");
    input.setAttribute("aria-label", `コピーするテキスト ${number}`);
    button.setAttribute("aria-label", `メモ ${number} をコピー`);
    row.querySelector('.reorder-handle').setAttribute('aria-label', `メモ ${number} を並べ替え（↑↓キーでも移動）`);
    updateNoteState(row);
    CopyNotesLimits.attach(input);
    CopyNotesEditor.attach(input, { enabled: () => detection.code });
    input.addEventListener("focus", () => updateLinkState(input));
    input.addEventListener("blur", () => updateLinkState(input));
    input.addEventListener("input", () => {
      clearTimeout(copiedTimer);
      updateNoteState(row);
      highlight(input);
      resize(input);
      saveNotes();
      autoSync.changed();
    });
    row.querySelector('.download-button').addEventListener('click', async () => {
      const images = [...row.noteImages];
      if (!images.length) return;
      try {
        if (CopyNotesVideos.referenceId(images[0])) await CopyNotesVideos.download(images[0]);
        else await CopyNotesImages.download(images);
        announce('ダウンロードを開始しました');
      } catch { announce('ダウンロードできませんでした'); }
    });
    button.addEventListener("click", async () => {
      const text = input.value;
      const images = [...row.noteImages];
      if (button.disabled || !text && !images.length) return;
      try {
        if (images.length) {
          if (CopyNotesVideos.referenceId(images[0])) await CopyNotesVideos.copy(images[0]);
          else await CopyNotesImages.copy(text, images);
        } else if (navigator.clipboard?.writeText) {
          try { await navigator.clipboard.writeText(text); }
          catch { fallbackCopy(input, text); }
        } else {
          fallbackCopy(input, text);
        }
        if (input.value === text && CopyNotesImages.equal(row.noteImages, images)) {
          clearTimeout(copiedTimer);
          button.setAttribute("data-copied", "");
          copiedTimer = setTimeout(() => button.removeAttribute("data-copied"), 1800);
        }
        announce(CopyNotesVideos.referenceId(images[0]) ? '動画をコピーしました' : 'コピーしました');
      } catch (error) {
        if (images.length) {
          announce(CopyNotesVideos.referenceId(images[0]) ? error.message || '動画をコピーできませんでした' : error.message === 'このブラウザは画像のコピーに対応していません' ? error.message : '画像をコピーできませんでした');
        } else {
          input.focus();
          input.select();
          announce("コピーできませんでした。選択したテキストを手動でコピーしてください");
        }
      }
    });
    list.append(row);
    highlight(input);
    resize(input);
    scheduleResizeNotes();
    return row;
  }

  renderNotes();
  bootstrap();
  addButton.addEventListener("click", () => {
    if (activeTab !== 'device' && !authenticated) return;
    addNote("");
    saveNotes();
    autoSync.changed();
  });
  window.addEventListener('resize', scheduleResizeNotes);
  window.visualViewport?.addEventListener('resize', scheduleResizeNotes);
  window.addEventListener('load', scheduleResizeNotes);
  document.fonts?.ready.then(scheduleResizeNotes);
  if (globalThis.ResizeObserver) {
    let measuredWidth = -1;
    new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (width > 0 && width !== measuredWidth) {
        measuredWidth = width;
        scheduleResizeNotes();
      }
    }).observe(list);
  }
  list.addEventListener('compositionstart', event => composingInputs.add(event.target));
  list.addEventListener('compositionend', event => {
    setTimeout(() => {
      composingInputs.delete(event.target);
      releaseIdle(); autoSync.changed();
    }, 0);
  });
  list.addEventListener('focusout', event => { composingInputs.delete(event.target); releaseIdle(); });
  window.addEventListener('pagehide', () => { compactNotes(); autoSync.pause(); });
  window.addEventListener('pageshow', event => { if (event.persisted) compactNotes(); scheduleResizeNotes(); autoSync.refresh(); });
  window.addEventListener('online', () => autoSync.refresh());
  window.addEventListener('offline', () => autoSync.pause());
  window.addEventListener('focus', () => { refreshDeviceNotes(); autoSync.refresh(); });
  window.addEventListener('storage', event => {
    if ((event.key === detectionKey || event.key === null) && (!event.storageArea || event.storageArea === localStorage)) {
      detection = readDetection(); refreshDetection();
    }
    if (event.key === CopyNotesDeviceStorage.key || event.key === null) refreshDeviceNotes();
    if (event.key === categoryCacheKey('device') || event.key === null) {
      const saved = readCategoryCache('device');
      deviceCategories = saved.categories; deviceSelectedCategoryId = saved.selectedCategoryId;
      updateCategoryBar(); filterNotesByCategory();
    }
    if (activeTab !== 'device' && roomId && (event.key === categoryCacheKey(cloudTab, roomId) || event.key === null)) {
      loadCloudCategoryCache(cloudTab, cloudStates[cloudTab]);
      updateCategoryBar(); filterNotesByCategory();
      if (cloudStates[cloudTab].categoriesDirty) autoSync.changed();
    }
    if (event.key === CopyNotesReorder.orderPrefix + orderWorkspace() || event.key === null) {
      waitForIdle().then(() => renderNotes(true));
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      compactNotes(); composingInputs.clear(); releaseIdle(); autoSync.pause();
    } else { scheduleResizeNotes(); autoSync.refresh(); }
  });
})().catch(error => {
  const status = document.querySelector('#status');
  status.textContent = error.message || '保存された画像を読み込めませんでした。再読み込みしてください';
  status.setAttribute('data-visible', '');
  document.querySelector('#addNote').disabled = true;
});
