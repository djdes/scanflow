/* global App, SfI18n, ViewPosition */
/* Админка языков и переводов ScanFlow (#/translations) — по аналогии с WeSetup. */
(function () {
  'use strict';

  var ALL_SECTIONS = 'all';
  var MAX_LOCALES = 4;
  var AUTO_BATCH = 30;
  var POLL_MS = 4000;
  var DISMISSED_JOB_KEY = 'sf-tr-dismissed-job';

  function readDismissedJobId() {
    try { return localStorage.getItem(DISMISSED_JOB_KEY) || ''; } catch (e) { return ''; }
  }

  function writeDismissedJobId(id) {
    try {
      if (id) localStorage.setItem(DISMISSED_JOB_KEY, id);
      else localStorage.removeItem(DISMISSED_JOB_KEY);
    } catch (e) { /* ignore */ }
  }

  var state = {
    wired: false,
    loading: false,
    listRequest: 0,
    actor: { canEditTranslations: false, canManageLanguages: false },
    languages: [],
    hidden: [],
    nightly: false,
    job: null,
    dismissedJobId: readDismissedJobId(),
    categories: [],
    translators: [],
    rows: [],
    candidateCounts: {},
    total: 0,
    page: 1,
    totalPages: 1,
    window: [1],
    view: {
      section: ALL_SECTIONS,
      filter: 'all',
      query: '',
      page: 1,
      locales: ['en', 'uz'],
    },
    drafts: {}, // `${locale}::${key}` -> { locale, key, value, rejected? }
    panelOpen: true,
    translatorsOpen: false,
    glossaryOpen: false,
    glossary: [],
    glossaryDraft: { translations: {} },
    autoPublishReady: true,
    auditModal: null, // { locale, loading, report }
    catsOpen: false,
    pickerOpen: false,
    pollTimer: null,
    searchTimer: null,
    autoRun: { running: false, stop: false, locale: '', done: 0, total: 0, waitingSec: 0 },
    modal: null, // { rowIndex, locale }
    confirm: null, // { title, text, confirmLabel, onConfirm }
    modalHistory: [],
    modalError: '',
  };

  function tr(key, params, fallback) {
    return (window.SfI18n && window.SfI18n.t(key, params, fallback)) || fallback || key;
  }

  function esc(s) {
    return App.esc(s);
  }

  function draftId(locale, key) {
    return locale + '::' + key;
  }

  function errText(code, expected) {
    if (code === 'argument_mismatch') {
      return tr('translationEditor.errors.argument_mismatch', { expected: expected || '' }, 'Подстановки должны совпадать с исходником: ' + (expected || ''));
    }
    return tr('translationEditor.errors.' + code, null, tr('translationEditor.errors.generic', null, 'Не удалось выполнить операцию'));
  }

  function parseHashView() {
    var raw = window.location.hash || '';
    var qIdx = raw.indexOf('?');
    var sp = new URLSearchParams(qIdx === -1 ? '' : raw.slice(qIdx + 1));
    var section = sp.get('section') || ALL_SECTIONS;
    var filter = sp.get('filter') || 'all';
    if (['all', 'modified', 'untranslated', 'stale'].indexOf(filter) === -1) filter = 'all';
    var query = sp.get('q') || '';
    var page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1);
    var locs = (sp.get('locales') || '').split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s && s !== 'ru'; });
    if (!locs.length) locs = ['en', 'uz'];
    if (locs.length > MAX_LOCALES) locs = locs.slice(0, MAX_LOCALES);
    state.view = { section: section, filter: filter, query: query, page: page, locales: locs };
  }

  function pushHashView(replace) {
    var sp = new URLSearchParams();
    if (state.view.section && state.view.section !== ALL_SECTIONS) sp.set('section', state.view.section);
    if (state.view.filter && state.view.filter !== 'all') sp.set('filter', state.view.filter);
    if (state.view.query && state.view.query.trim()) sp.set('q', state.view.query.trim());
    if (state.view.page > 1) sp.set('page', String(state.view.page));
    if (state.view.locales.length) sp.set('locales', state.view.locales.join(','));
    var qs = sp.toString();
    var target = '#/translations' + (qs ? '?' + qs : '');
    if (window.location.hash !== target) {
      if (replace) history.replaceState(history.state, '', target);
      else window.location.hash = target;
    }
  }

  function langName(code) {
    var found = state.languages.find(function (l) { return l.locale === code; });
    return found ? found.name : code.toUpperCase();
  }

  function highlightHtml(text, query) {
    var q = String(query || '').trim().toLowerCase();
    if (!q || !text) return esc(text);
    var tokens = q.split(/\s+/).filter(Boolean);
    if (!tokens.length) return esc(text);
    var lower = String(text).toLowerCase();
    var marks = new Array(text.length);
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      var from = 0;
      while (from < lower.length) {
        var idx = lower.indexOf(tok, from);
        if (idx === -1) break;
        for (var j = idx; j < idx + tok.length; j++) marks[j] = true;
        from = idx + tok.length;
      }
    }
    var out = '';
    var s = 0;
    while (s < text.length) {
      var m = Boolean(marks[s]);
      var e = s + 1;
      while (e < text.length && Boolean(marks[e]) === m) e++;
      var chunk = esc(text.slice(s, e));
      out += m ? '<mark class="tr-mark">' + chunk + '</mark>' : chunk;
      s = e;
    }
    return out;
  }

  function placeholderList(text) {
    var out = [];
    var re = /\{([a-zA-Z_][a-zA-Z0-9_]*)(?:,|\})/g;
    var m;
    while ((m = re.exec(String(text || ''))) !== null) {
      if (out.indexOf(m[1]) === -1) out.push(m[1]);
    }
    return out;
  }

  function jobActive(job) {
    return job && (job.status === 'waiting' || (job.status === 'running' && !job.stale));
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (state.active && jobActive(state.job)) {
      state.pollTimer = setTimeout(pollJob, state.job.status === 'waiting' ? 60000 : POLL_MS);
    }
  }

  async function pollJob() {
    try {
      var res = await App.apiJson('/translations/auto');
      var previous = state.job;
      state.job = res.job || null;
      if (!jobActive(state.job) || state.job.status !== previous?.status || state.job.locale !== previous?.locale) {
        if (state.modal) state.refreshOnClose = true;
        else await fetchList(true);
      }
      var banner = document.getElementById('tr-job-slot');
      if (banner) banner.innerHTML = renderJobBanner();
      schedulePoll();
    } catch (e) {
      schedulePoll();
    }
  }

  async function fetchList(silent) {
    var request = ++state.listRequest;
    if (!silent && !state.rows.length) {
      state.loading = true;
      render();
    }
    var sp = new URLSearchParams();
    sp.set('section', state.view.section);
    sp.set('filter', state.view.filter);
    if (state.view.query) sp.set('q', state.view.query);
    sp.set('page', String(state.view.page));
    sp.set('locales', state.view.locales.join(','));
    try {
      var data = await App.apiJson('/translations?' + sp.toString());
      if (request !== state.listRequest) return;
      state.actor = data.actor || state.actor;
      state.languages = data.languages || [];
      window.SfI18n.updateOfferedLanguages(state.languages);
      state.hidden = data.hidden || [];
      state.nightly = Boolean(data.nightly);
      state.job = data.job || null;
      state.categories = data.categories || [];
      state.rows = data.rows || [];
      state.candidateCounts = data.candidateCounts || {};
      state.total = data.total || 0;
      state.page = data.page || 1;
      state.totalPages = data.totalPages || 1;
      state.window = data.window || [1];
      state.view.page = state.page;
      if (state.actor.canManageLanguages && !state.translators.length) {
        loadTranslators().catch(function () {});
      }
      schedulePoll();
    } catch (err) {
      if (request !== state.listRequest) return;
      if (err.status === 403) {
        App.notify(errText('forbidden'), 'error');
        App.navigate('#/settings');
      } else {
        App.notify(err.message || errText('generic'), 'error');
      }
    } finally {
      if (request === state.listRequest) {
        state.loading = false;
        render();
      }
    }
  }

  async function loadTranslators() {
    if (!state.actor.canManageLanguages) return;
    var data = await App.apiJson('/translations/translators');
    state.translators = data.translators || [];
    render();
  }

  async function toggleLocaleVisibility(locale, visible) {
    try {
      var data = await App.apiJson('/translations', { method: 'PATCH', body: { locale: locale, visible: visible } });
      state.hidden = data.hidden || [];
      state.languages.forEach(function (l) {
        l.visible = state.hidden.indexOf(l.locale) === -1;
      });
      window.SfI18n.updateOfferedLanguages(state.languages);
      render();
    } catch (err) {
      App.notify(errText(err.body && err.body.error || 'generic'), 'error');
    }
  }

  async function toggleNightly(enabled) {
    try {
      var data = await App.apiJson('/translations', { method: 'PATCH', body: { nightly: enabled } });
      state.nightly = Boolean(data.nightly);
      render();
    } catch (err) {
      App.notify(errText(err.body && err.body.error || 'generic'), 'error');
    }
  }

  function confirmWholeTranslate(locale) {
    var lang = state.languages.find(function (l) { return l.locale === locale; });
    if (!lang) return;
    var count = lang.missing + lang.stale;
    state.confirm = {
      title: tr('translationEditor.languages.confirmTitle', { language: lang.name, count: count }),
      text: tr('translationEditor.languages.confirmText'),
      confirmLabel: tr('translationEditor.languages.confirmStart'),
      onConfirm: function () { startWholeTranslate(locale); },
    };
    render();
  }

  async function startWholeTranslate(locale) {
    try {
      var data = await App.apiJson('/translations/auto', {
        method: 'POST',
        body: { whole: true, locale: locale, autoPublish: Boolean(state.autoPublishReady) },
      });
      state.job = data.job || null;
      schedulePoll();
      render();
    } catch (err) {
      var code = (err.body && err.body.error) || 'startFailed';
      App.notify(code === 'startFailed' ? tr('translationEditor.languages.startFailed') : errText(code), 'error');
    }
  }

  function indexedTargets() {
    return state.languages.filter(function (l) { return l.locale !== 'ru' && l.indexed; });
  }

  function confirmIndexedBatch() {
    var codes = indexedTargets().map(function (l) { return l.locale.toUpperCase(); });
    state.confirm = {
      title: tr('translationEditor.languages.confirmBatch', { locales: codes.join(', ') }),
      text: tr('translationEditor.languages.confirmText'),
      confirmLabel: tr('translationEditor.languages.confirmStart'),
      onConfirm: function () { startBatch('indexed', state.autoPublishReady); },
    };
    render();
  }

  async function startBatch(batch, autoPublish) {
    try {
      var data = await App.apiJson('/translations/auto', {
        method: 'POST',
        body: { batch: batch, autoPublish: Boolean(autoPublish) },
      });
      state.job = data.job || null;
      schedulePoll();
      render();
    } catch (err) {
      var code = (err.body && err.body.error) || 'startFailed';
      App.notify(code === 'startFailed' ? tr('translationEditor.languages.startFailed') : errText(code), 'error');
    }
  }

  async function openQualityAudit(locale) {
    state.auditModal = { locale: locale, loading: true, report: null };
    render();
    try {
      var report = await App.apiJson('/translations/audit?locale=' + encodeURIComponent(locale));
      if (state.auditModal && state.auditModal.locale === locale) {
        state.auditModal = { locale: locale, loading: false, report: report };
        render();
      }
    } catch (err) {
      state.auditModal = null;
      render();
      App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
    }
  }

  async function loadGlossary() {
    var data = await App.apiJson('/translations/glossary');
    state.glossary = data.entries || [];
    render();
  }

  function confirmResetAuto(locale) {
    var lang = state.languages.find(function (l) { return l.locale === locale; });
    if (!lang) return;
    state.confirm = {
      title: tr('translationEditor.languages.resetAutoConfirmTitle', { language: lang.name }),
      text: tr('translationEditor.languages.resetAutoConfirmText'),
      confirmLabel: tr('translationEditor.languages.resetAuto'),
      onConfirm: function () { resetAutoRows(locale); },
    };
    render();
  }

  async function resetAutoRows(locale) {
    try {
      var data = await App.apiJson('/translations/auto-rows?locale=' + encodeURIComponent(locale), { method: 'DELETE' });
      App.notify(tr('translationEditor.languages.resetAutoDone', { count: Number(data.deleted || 0) }), 'success');
      await fetchList(true);
    } catch (err) {
      App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
    }
  }

  async function hideIncomplete() {
    try {
      var data = await App.apiJson('/translations', { method: 'PATCH', body: { hideIncompleteBelow: 80 } });
      App.notify(tr('translationEditor.languages.hideIncompleteDone', { count: Number(data.newlyHidden || 0) }), 'success');
      await fetchList(true);
    } catch (err) {
      App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
    }
  }

  async function exportLocale(locale) {
    try {
      var res = await App.api('/translations/export?locale=' + encodeURIComponent(locale));
      if (!res.ok) throw new Error(errText('generic'));
      var blob = await res.blob();
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'scanflow-translations-' + locale + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    } catch (err) {
      App.notify(err.message || errText('generic'), 'error');
    }
  }

  async function importLocaleFile(locale, file) {
    try {
      var text = await file.text();
      var parsed = JSON.parse(text);
      var entries = Array.isArray(parsed) ? parsed : (parsed && parsed.entries ? parsed.entries : parsed);
      var res = await App.apiJson('/translations/import', {
        method: 'POST',
        body: { locale: locale, entries: entries, overwriteManual: false },
      });
      App.notify(tr('translationEditor.languages.importDone', {
        imported: res.imported || 0,
        skipped: res.skipped || 0,
        errors: (res.errors || []).length,
      }), 'success');
      await fetchList(true);
    } catch (err) {
      App.notify(errText((err.body && err.body.error) || 'bad_request'), 'error');
    }
  }

  async function stopWholeTranslate() {
    try {
      var data = await App.apiJson('/translations/auto', { method: 'DELETE' });
      state.job = data.job || null;
      schedulePoll();
      render();
    } catch (err) {
      App.notify(errText(err.body && err.body.error || 'generic'), 'error');
    }
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function runBatchDrafts(locale) {
    if (state.autoRun.running) return;
    state.autoRun = { running: true, stop: false, locale: locale, done: 0, total: 0, waitingSec: 0 };
    render();
    try {
      var sp = new URLSearchParams({
        candidates: '1',
        locale: locale,
        section: state.view.section,
        filter: state.view.filter,
      });
      if (state.view.query) sp.set('q', state.view.query);
      var meta = await App.apiJson('/translations/auto?' + sp.toString());
      var keys = meta.candidates || [];
      if (!keys.length) {
        App.notify(tr('translationEditor.errors.nothing_to_translate'), 'info');
        return;
      }
      state.autoRun.total = keys.length;
      render();
      var acceptedTotal = 0;
      var rejectedTotal = 0;
      var skippedTotal = 0;

      for (var i = 0; i < keys.length; i += AUTO_BATCH) {
        if (state.autoRun.stop) break;
        var chunk = keys.slice(i, i + AUTO_BATCH);
        var sent = false;
        while (!sent && !state.autoRun.stop) {
          try {
            var res = await App.apiJson('/translations/auto', {
              method: 'POST',
              body: { locale: locale, keys: chunk },
            });
            sent = true;
            var acc = res.accepted || {};
            Object.keys(acc).forEach(function (k) {
              state.drafts[draftId(locale, k)] = { locale: locale, key: k, value: acc[k] };
              acceptedTotal++;
            });
            rejectedTotal += (res.rejected || []).length;
            skippedTotal += Number(res.skippedManual || 0);
            state.autoRun.done = Math.min(keys.length, i + chunk.length);
            render();
          } catch (err) {
            if (err.status === 429) {
              var wait = Number((err.body && err.body.retryAfter) || 15);
              while (wait > 0 && !state.autoRun.stop) {
                state.autoRun.waitingSec = wait;
                render();
                await sleepMs(1000);
                wait--;
              }
              state.autoRun.waitingSec = 0;
              render();
            } else {
              App.notify(errText((err.body && err.body.error) || 'ai_failed'), 'error');
              state.autoRun.stop = true;
              break;
            }
          }
        }
      }
      if (state.autoRun.stop) {
        App.notify(tr('translationEditor.toasts.autoStopped', { done: state.autoRun.done, total: state.autoRun.total }), 'info');
      } else {
        App.notify(tr('translationEditor.toasts.autoDone', { count: acceptedTotal }), 'success');
        if (rejectedTotal > 0) App.notify(tr('translationEditor.toasts.autoRejected', { count: rejectedTotal }), 'info');
        if (skippedTotal > 0) App.notify(tr('translationEditor.toasts.autoSkipped', { count: skippedTotal }), 'info');
      }
    } finally {
      state.autoRun = { running: false, stop: false, locale: '', done: 0, total: 0, waitingSec: 0 };
      render();
    }
  }

  async function saveSingleCell(locale, key, value, keep) {
    var data = await App.apiJson('/translations', {
      method: 'PUT',
      body: { locale: locale, key: key, value: value, keep: Boolean(keep) },
    });
    delete state.drafts[draftId(locale, key)];
    return data;
  }

  async function saveAllDrafts() {
    var list = Object.values(state.drafts);
    if (!list.length || state.saving) return;
    state.saving = true;
    try {
      var okCount = 0;
      for (var offset = 0; offset < list.length; offset += 200) {
        var items = list.slice(offset, offset + 200).map(function (d) {
          return { locale: d.locale, key: d.key, value: d.value };
        });
        var res = await App.apiJson('/translations', { method: 'PUT', body: { items: items } });
        (res.results || []).forEach(function (item) {
          var id = draftId(item.locale, item.key);
          if (item.ok) {
            if (state.drafts[id]?.value === item.value) delete state.drafts[id];
            okCount++;
          } else if (state.drafts[id]) {
            state.drafts[id].error = errText(item.code, item.expected);
          }
        });
      }
      App.notify(tr('translationEditor.toasts.savedMany', { count: okCount }), okCount ? 'success' : 'error');
      await fetchList(true);
    } catch (err) {
      App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
    } finally {
      state.saving = false;
    }
  }

  async function openCellModal(rowIndex, locale) {
    var row = state.rows[rowIndex];
    if (!row) return;
    state.modal = { rowIndex: rowIndex, locale: locale };
    state.modalError = '';
    state.modalHistory = [];
    render();
    try {
      var data = await App.apiJson('/translations/history?locale=' + encodeURIComponent(locale) + '&key=' + encodeURIComponent(row.key) + '&limit=20');
      if (state.modal && state.modal.rowIndex === rowIndex && state.modal.locale === locale) {
        state.modalHistory = data.items || [];
        renderModalOnly();
      }
    } catch (e) { /* история необязательна */ }
    setTimeout(function () {
      var ta = document.getElementById('tr-modal-textarea');
      if (ta) ta.focus();
    }, 20);
  }

  function closeModal() {
    state.modal = null;
    state.modalError = '';
    render();
    if (state.refreshOnClose) {
      state.refreshOnClose = false;
      fetchList(true);
    }
  }

  function renderJobBanner() {
    var job = state.job;
    if (!job) return '';
    if (!jobActive(job) && job.id && job.id === state.dismissedJobId) return '';
    var name = langName(job.locale);
    var pct = job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
    var cls = 'tr-job-bar';
    var msg = '';
    var actions = '';

    if (jobActive(job)) {
      cls += ' is-running';
      if (job.status === 'waiting') {
        var reset = new Date(job.retryAtMs).toLocaleString(window.SfI18n.format, {
          timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        });
        msg = tr('translationEditor.languages.jobWaitingQuota', { language: name, done: job.done, total: job.total, reset: reset });
      } else {
        msg = job.stopRequested
          ? tr('translationEditor.languages.jobStopping')
          : (job.retrying ? tr('translationEditor.languages.jobRetrying') : tr('translationEditor.languages.jobRunning', { language: name, done: job.done, total: job.total }));
      }
      if (state.actor.canManageLanguages && !job.stopRequested) {
        actions = '<button type="button" class="btn btn-outline btn-sm" data-tr-act="job-stop">' + esc(tr('translationEditor.actions.stop')) + '</button>';
      }
    } else if (job.status === 'done') {
      cls += ' is-done';
      msg = tr('translationEditor.languages.jobDone', { language: name, done: job.done, rejected: job.rejected });
      actions = '<button type="button" class="btn btn-outline btn-sm" data-tr-act="job-dismiss">' + esc(tr('translationEditor.languages.dismiss')) + '</button>';
    } else {
      cls += ' is-failed';
      msg = job.status === 'failed'
        ? tr('translationEditor.languages.jobFailed', { language: name, done: job.done, total: job.total }) + ' ' + tr('translationEditor.languages.jobErrors.' + (job.errorCode || 'internal'))
        : tr('translationEditor.languages.jobInterrupted', { language: name, done: job.done, total: job.total });
      if (state.actor.canManageLanguages) {
        actions += '<button type="button" class="btn btn-primary btn-sm" data-tr-act="job-continue" data-locale="' + esc(job.locale) + '">' + esc(tr('translationEditor.languages.continue')) + '</button>';
      }
      actions += '<button type="button" class="btn btn-outline btn-sm" data-tr-act="job-dismiss">' + esc(tr('translationEditor.languages.dismiss')) + '</button>';
    }
    var rejectedHtml = Array.isArray(job.rejectedKeys) && job.rejectedKeys.length
      ? '<div class="tr-job-rejected"><span>' + esc(tr('translationEditor.languages.rejectedKeysTitle')) + '</span> '
        + job.rejectedKeys.slice(0, 15).map(function (k) {
          return '<button type="button" class="tr-rejected-chip" data-tr-act="jump-key" data-key="' + esc(k) + '" data-locale="' + esc(job.locale) + '">' + esc(k) + '</button>';
        }).join(' ')
        + '</div>'
      : '';

    var queueHtml = Array.isArray(job.queue) && job.queue.length
      ? '<div class="tr-subtitle">' + esc(tr('translationEditor.languages.queueInfo', { locales: job.queue.map(function (l) { return l.toUpperCase(); }).join(', ') })) + '</div>'
      : '';

    return '<div class="' + cls + '" role="status">'
      + '<div class="tr-job-info"><span>' + esc(msg) + '</span>'
      + queueHtml
      + '<div class="tr-job-progress"><span style="width:' + pct + '%"></span></div>'
      + rejectedHtml + '</div>'
      + '<div class="tr-job-actions">' + actions + '</div></div>';
  }

  function renderLanguagesPanel() {
    var readyCount = state.languages.filter(function (l) { return l.missing === 0 && !l.stale; }).length;
    var hiddenCount = state.languages.filter(function (l) { return !l.visible; }).length;
    var summary = tr('translationEditor.languages.summary', {
      total: state.languages.length,
      ready: readyCount,
      hidden: hiddenCount,
    });
    var canManage = state.actor.canManageLanguages;
    var jobLive = jobActive(state.job);

    var cards = state.languages.map(function (lang) {
      var isRu = lang.locale === 'ru';
      var statusText = lang.missing === 0 && !lang.stale
        ? tr('translationEditor.languages.complete')
        : tr('translationEditor.languages.progress', { percent: lang.percent, missing: lang.missing });
      var staleBadge = lang.stale > 0
        ? '<span class="tr-badge tr-badge--warn">' + esc(tr('translationEditor.languages.outdated', { count: lang.stale })) + '</span>'
        : '';
      var notReadyBadge = (!isRu && lang.visible && lang.percent < 80)
        ? '<span class="tr-badge tr-badge--err">' + esc(tr('translationEditor.languages.notReadyWarn')) + '</span>'
        : '';
      var seoBadge = lang.indexed
        ? '<span class="tr-badge tr-badge--ok">' + esc(tr('translationEditor.languages.indexed')) + '</span>'
        : '<span class="tr-badge">' + esc(tr('translationEditor.languages.noindex')) + '</span>';
      var visToggle = isRu
        ? '<span class="tr-badge tr-badge--info">' + esc(tr('common.yes', null, 'Да')) + '</span>'
        : '<label class="toggle" title="' + esc(tr('translationEditor.languages.show')) + '">'
          + '<input type="checkbox" data-tr-vis="' + esc(lang.locale) + '"' + (lang.visible ? ' checked' : '') + (canManage ? '' : ' disabled') + '>'
          + '<span class="toggle-slider"></span></label>';
      var actionBtns = [];
      if (!isRu && canManage && (lang.missing > 0 || lang.stale > 0)) {
        actionBtns.push('<button type="button" class="btn btn-outline btn-sm" data-tr-act="whole-translate" data-locale="' + esc(lang.locale) + '"' + (jobLive ? ' disabled' : '') + '>' + esc(tr('translationEditor.languages.translate')) + '</button>');
      }
      if (!isRu && canManage && lang.automatic > 0) {
        actionBtns.push('<button type="button" class="btn btn-outline btn-sm" data-tr-act="reset-auto" data-locale="' + esc(lang.locale) + '"' + (jobLive ? ' disabled' : '') + '>' + esc(tr('translationEditor.languages.resetAuto')) + '</button>');
      }
      if (!isRu) {
        actionBtns.push('<button type="button" class="btn btn-outline btn-sm" data-tr-act="quality-audit" data-locale="' + esc(lang.locale) + '">' + esc(tr('translationEditor.audit.button')) + '</button>');
      }
      actionBtns.push('<button type="button" class="btn btn-outline btn-sm" data-tr-act="export-locale" data-locale="' + esc(lang.locale) + '">' + esc(tr('translationEditor.languages.exportJson')) + '</button>');
      actionBtns.push('<button type="button" class="btn btn-outline btn-sm" data-tr-act="import-locale" data-locale="' + esc(lang.locale) + '">' + esc(tr('translationEditor.languages.importJson')) + '</button>');

      return '<div class="tr-lang-card">'
        + '<div class="tr-lang-card-top">'
        + '<div class="tr-lang-name"><strong>' + esc(lang.name) + '</strong><span class="tr-lang-code">' + esc(lang.locale) + '</span></div>'
        + visToggle
        + '</div>'
        + '<div class="tr-lang-badges">' + seoBadge + notReadyBadge + staleBadge + '</div>'
        + '<div class="tr-lang-meter"><span style="width:' + lang.percent + '%"></span></div>'
        + '<div class="tr-lang-meta">' + esc(statusText) + '</div>'
        + '<div class="tr-lang-actions">' + actionBtns.join('') + '</div>'
        + '</div>';
    }).join('');

    var hasVisibleIncomplete = state.languages.some(function (l) { return l.locale !== 'ru' && l.visible && l.percent < 80; });
    var bulkControls = canManage
      ? '<div class="tr-bulk-bar">'
        + '<button type="button" class="btn btn-primary btn-sm" data-tr-act="batch-indexed"' + (jobLive ? ' disabled' : '') + '>' + esc(tr('translationEditor.languages.translateIndexed', { count: indexedTargets().length })) + '</button>'
        + '<label class="tr-check-inline"><input type="checkbox" data-tr-autopublish' + (state.autoPublishReady ? ' checked' : '') + '> <span>' + esc(tr('translationEditor.languages.autoPublishLabel')) + '</span></label>'
        + (hasVisibleIncomplete ? '<button type="button" class="btn btn-outline btn-sm" data-tr-act="hide-incomplete">' + esc(tr('translationEditor.languages.hideIncomplete')) + '</button>' : '')
        + '</div>'
      : '';

    return '<div class="tr-panel">'
      + '<button type="button" class="tr-panel-toggle" data-tr-act="toggle-panel" aria-expanded="' + String(state.panelOpen) + '">'
      + '<div class="tr-panel-title"><strong>' + esc(tr('translationEditor.languages.title')) + '</strong><span>' + esc(summary) + '</span></div>'
      + '<span>' + (state.panelOpen ? '▲' : '▼') + '</span></button>'
      + '<div class="tr-panel-body"' + (state.panelOpen ? '' : ' hidden') + '>'
      + '<div id="tr-job-slot">' + renderJobBanner() + '</div>'
      + '<p class="tr-subtitle">' + esc(tr('translationEditor.languages.hint')) + (canManage ? '' : ' ' + esc(tr('translationEditor.languages.readOnly'))) + '</p>'
      + bulkControls
      + '<div class="tr-nightly-row">'
      + '<div class="tr-nightly-copy"><strong>' + esc(tr('translationEditor.languages.autoNew')) + '</strong><span>' + esc(tr('translationEditor.languages.autoNewHint')) + '</span></div>'
      + '<label class="toggle"><input type="checkbox" data-tr-nightly' + (state.nightly ? ' checked' : '') + (canManage ? '' : ' disabled') + '><span class="toggle-slider"></span></label>'
      + '</div>'
      + '<div class="tr-lang-grid">' + cards + '</div>'
      + '<input type="file" id="tr-import-file" accept="application/json,.json" hidden>'
      + '</div></div>';
  }

  function renderTranslatorsPanel() {
    if (!state.actor.canManageLanguages) return '';
    var listHtml = state.translators.length
      ? state.translators.map(function (u) {
        return '<div class="tr-translator-row">'
          + '<span><strong>' + esc(u.username) + '</strong>' + (u.email ? ' · ' + esc(u.email) : '') + '</span>'
          + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="revoke-translator" data-login="' + esc(u.username) + '">' + esc(tr('translationEditor.translators.revoke')) + '</button>'
          + '</div>';
      }).join('')
      : '<p class="tr-subtitle">' + esc(tr('translationEditor.translators.empty')) + '</p>';

    return '<div class="tr-panel">'
      + '<button type="button" class="tr-panel-toggle" data-tr-act="toggle-translators" aria-expanded="' + String(state.translatorsOpen) + '">'
      + '<div class="tr-panel-title"><strong>' + esc(tr('translationEditor.translators.title')) + '</strong><span>' + esc(tr('translationEditor.translators.description')) + '</span></div>'
      + '<span>' + (state.translatorsOpen ? '▲' : '▼') + '</span></button>'
      + '<div class="tr-panel-body"' + (state.translatorsOpen ? '' : ' hidden') + '>'
      + '<form class="tr-translators-form" id="tr-translator-form">'
      + '<input type="text" id="tr-translator-input" placeholder="' + esc(tr('translationEditor.translators.placeholder')) + '">'
      + '<button type="submit" class="btn btn-primary btn-sm">' + esc(tr('translationEditor.translators.grant')) + '</button>'
      + '</form>'
      + '<div class="tr-translators-list">' + listHtml + '</div>'
      + '</div></div>';
  }

  function renderGlossaryForm() {
    var draft = state.glossaryDraft;
    var fields = state.languages.filter(function (l) { return l.locale !== 'ru'; }).map(function (l) {
      return '<label>' + esc(l.name) + ' (' + esc(l.locale.toUpperCase()) + ')'
        + '<input type="text" maxlength="200" data-glossary-lang="' + esc(l.locale) + '" value="'
        + esc(draft.translations[l.locale] || '') + '"></label>';
    }).join('');
    return '<form class="tr-glossary-form" id="tr-glossary-form">'
      + '<input type="text" id="tr-glossary-term" maxlength="191" placeholder="' + esc(tr('translationEditor.glossary.termPlaceholder')) + '" value="' + esc(draft.term || '') + '" required>'
      + '<input type="text" id="tr-glossary-note" maxlength="500" placeholder="' + esc(tr('translationEditor.glossary.note')) + '" value="' + esc(draft.note || '') + '">'
      + '<label class="tr-check-inline"><input type="checkbox" id="tr-glossary-dnt"' + (draft.doNotTranslate ? ' checked' : '') + '> <span>' + esc(tr('translationEditor.glossary.doNotTranslate')) + '</span></label>'
      + '<details class="tr-glossary-locales"' + (draft.expanded ? ' open' : '') + '><summary>' + esc(tr('translationEditor.glossary.languages')) + '</summary>'
      + '<div>' + fields + '</div></details>'
      + '<button type="submit" class="btn btn-primary btn-sm">' + esc(tr('translationEditor.glossary.save')) + '</button>'
      + (draft.id ? '<button type="button" class="btn btn-outline btn-sm" data-tr-act="glossary-cancel">' + esc(tr('common.cancel')) + '</button>' : '')
      + '</form>';
  }

  function renderGlossaryPanel() {
    var rowsHtml = state.glossary.length
      ? state.glossary.map(function (g) {
        var transPairs = Object.entries(g.translations || {}).map(function (pair) {
          return '<span class="tr-badge">' + esc(pair[0].toUpperCase() + ': ' + pair[1]) + '</span>';
        }).join(' ');
        var delBtn = (!g.builtIn && state.actor.canManageLanguages && g.id > 0)
          ? '<button type="button" class="btn btn-outline btn-sm" data-tr-act="glossary-delete" data-id="' + esc(g.id) + '">' + esc(tr('common.delete', null, 'Удалить')) + '</button>'
          : '';
        return '<div class="tr-glossary-row">'
          + '<div class="tr-glossary-main"><strong>' + esc(g.term) + '</strong>'
          + (g.doNotTranslate ? ' <span class="tr-badge tr-badge--info">' + esc(tr('translationEditor.glossary.doNotTranslate')) + '</span>' : '')
          + (g.note ? ' <span class="tr-subtitle">' + esc(g.note) + '</span>' : '')
          + (transPairs ? '<div class="tr-glossary-pairs">' + transPairs + '</div>' : '')
          + '</div>'
          + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="glossary-edit" data-id="' + esc(g.id) + '">' + esc(tr('common.edit')) + '</button>'
          + delBtn
          + '</div>';
      }).join('')
      : '<p class="tr-subtitle">—</p>';

    return '<div class="tr-panel">'
      + '<button type="button" class="tr-panel-toggle" data-tr-act="toggle-glossary" aria-expanded="' + String(state.glossaryOpen) + '">'
      + '<div class="tr-panel-title"><strong>' + esc(tr('translationEditor.glossary.title')) + '</strong><span>' + esc(String(state.glossary.length)) + '</span></div>'
      + '<span>' + (state.glossaryOpen ? '▲' : '▼') + '</span></button>'
      + '<div class="tr-panel-body"' + (state.glossaryOpen ? '' : ' hidden') + '>'
      + '<p class="tr-subtitle">' + esc(tr('translationEditor.glossary.description')) + '</p>'
      + renderGlossaryForm()
      + '<div class="tr-glossary-list">' + rowsHtml + '</div>'
      + '</div></div>';
  }

  function renderAuditModal() {
    if (!state.auditModal) return '';
    var am = state.auditModal;
    var name = langName(am.locale);
    var body = '';
    if (am.loading) {
      body = '<p class="tr-subtitle">' + esc(tr('translationEditor.loading')) + '</p>';
    } else if (am.report) {
      var rep = am.report;
      var summary = tr('translationEditor.audit.summary', {
        translated: rep.translatedKeys,
        total: rep.totalKeys,
        issues: rep.totalIssues,
      });
      var counts = Object.entries(rep.countsByKind || {})
        .filter(function (kv) { return kv[1] > 0; })
        .map(function (kv) { return '<span class="tr-badge tr-badge--warn">' + esc(kv[0] + ': ' + kv[1]) + '</span>'; })
        .join(' ');
      var list = rep.issues && rep.issues.length
        ? rep.issues.slice(0, 80).map(function (it) {
          var badgeCls = it.severity === 'error' ? 'tr-badge--err' : (it.severity === 'warn' ? 'tr-badge--warn' : 'tr-badge--info');
          return '<div class="tr-audit-item">'
            + '<div class="tr-audit-item-top">'
            + '<button type="button" class="tr-rejected-chip" data-tr-act="jump-key" data-key="' + esc(it.key) + '" data-locale="' + esc(am.locale) + '">' + esc(it.key) + '</button>'
            + '<span class="tr-badge ' + badgeCls + '">' + esc(it.kind) + '</span>'
            + '<span class="tr-subtitle">' + esc(it.detail) + '</span>'
            + '</div>'
            + '<div class="tr-audit-vals"><span><b>RU:</b> ' + esc(it.ru.slice(0, 120)) + '</span><span><b>' + esc(am.locale.toUpperCase()) + ':</b> ' + esc(it.value.slice(0, 120)) + '</span></div>'
            + '</div>';
        }).join('')
        : '<p class="tr-subtitle">' + esc(tr('translationEditor.audit.clean')) + '</p>';
      body = '<p class="tr-subtitle">' + esc(summary) + '</p>'
        + (counts ? '<div class="tr-audit-counts">' + counts + '</div>' : '')
        + '<div class="tr-audit-list">' + list + '</div>';
    }
    return '<div class="tr-modal-backdrop" id="tr-audit-wrap">'
      + '<div class="tr-modal" role="dialog" aria-modal="true" style="width:min(760px,100%);max-height:85vh;overflow:auto">'
      + '<div class="tr-modal-head"><h3>' + esc(tr('translationEditor.audit.title', { language: name })) + '</h3>'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="audit-close">' + esc(tr('common.close', null, 'Закрыть')) + '</button></div>'
      + body
      + '</div></div>';
  }

  function renderCellBadges(cell, draft) {
    var out = [];
    if (draft) out.push('<span class="tr-badge tr-badge--info">' + esc(tr('translationEditor.rowState.draft')) + '</span>');
    if (draft && draft.error) out.push('<span class="tr-badge tr-badge--err">!</span>');
    if (cell.manual) out.push('<span class="tr-badge tr-badge--ok">' + esc(tr('translationEditor.rowState.modified')) + '</span>');
    else if (cell.automatic) out.push('<span class="tr-badge">' + esc(tr('translationEditor.rowState.automatic')) + '</span>');
    if (cell.stale) out.push('<span class="tr-badge tr-badge--warn">' + esc(tr('translationEditor.rowState.stale')) + '</span>');
    if (cell.untranslated && !draft) out.push('<span class="tr-badge tr-badge--err">' + esc(tr('translationEditor.rowState.untranslated')) + '</span>');
    return out.length ? '<span class="tr-cell-badges">' + out.join('') + '</span>' : '';
  }

  function renderEditor() {
    var filterBtns = ['all', 'modified', 'untranslated', 'stale'].map(function (f) {
      return '<button type="button" class="tr-filter-btn' + (state.view.filter === f ? ' is-active' : '') + '" data-tr-filter="' + f + '">'
        + esc(tr('translationEditor.filters.' + f)) + '</button>';
    }).join('');

    var pickerList = state.languages.filter(function (l) { return l.locale !== 'ru'; }).map(function (l) {
      var checked = state.view.locales.indexOf(l.locale) !== -1;
      var disabled = !checked && state.view.locales.length >= MAX_LOCALES;
      return '<label class="tr-picker-item"><input type="checkbox" data-tr-pick="' + esc(l.locale) + '"' + (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '>'
        + '<span>' + esc(l.name) + ' (' + esc(l.locale.toUpperCase()) + ')</span></label>';
    }).join('');

    var picker = '<div class="tr-picker">'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="toggle-picker">'
      + esc(tr('translationEditor.languagePicker.button', { list: state.view.locales.map(function (c) { return c.toUpperCase(); }).join(', ') }))
      + '</button>'
      + '<div class="tr-picker-pop"' + (state.pickerOpen ? '' : ' hidden') + '>'
      + '<strong>' + esc(tr('translationEditor.languagePicker.title')) + '</strong>'
      + '<span class="tr-subtitle">' + esc(tr('translationEditor.languagePicker.hint', { max: MAX_LOCALES })) + '</span>'
      + '<div class="tr-picker-list">' + pickerList + '</div>'
      + '</div></div>';

    var totalAll = state.categories.reduce(function (s, c) { return s + c.count; }, 0);
    var catItems = '<button type="button" class="tr-cat-btn' + (state.view.section === ALL_SECTIONS ? ' is-active' : '') + '" data-tr-cat="' + ALL_SECTIONS + '">'
      + '<span>' + esc(tr('translationEditor.categories.all')) + '</span><span class="tr-cat-count">' + totalAll + '</span></button>'
      + state.categories.map(function (c) {
        return '<button type="button" class="tr-cat-btn' + (state.view.section === c.id ? ' is-active' : '') + '" data-tr-cat="' + esc(c.id) + '">'
          + '<span>' + esc(c.label) + '</span><span class="tr-cat-count">' + c.count + '</span></button>';
      }).join('');

    var autoStrip = '';
    if (state.autoRun.running) {
      var autoText = state.autoRun.waitingSec > 0
        ? tr('translationEditor.autoWaiting', { seconds: state.autoRun.waitingSec })
        : tr('translationEditor.autoBusy', { done: state.autoRun.done, total: state.autoRun.total });
      autoStrip = '<span class="tr-badge tr-badge--info">' + esc(autoText) + '</span>'
        + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="auto-stop">' + esc(tr('translationEditor.actions.stop')) + '</button>';
    } else {
      autoStrip = state.view.locales.map(function (loc) {
        var missing = Object.prototype.hasOwnProperty.call(state.candidateCounts, loc)
          ? Number(state.candidateCounts[loc]) || 0
          : 0;
        return '<button type="button" class="btn btn-outline btn-sm" data-tr-act="auto-batch" data-locale="' + esc(loc) + '"' + (missing === 0 ? ' disabled' : '') + '>'
          + esc(tr('translationEditor.actions.autoBatch', { language: loc.toUpperCase(), count: missing }))
          + '</button>';
      }).join('');
    }

    var thead = '<tr><th class="tr-key-cell">' + esc(tr('translationEditor.keyColumn')) + '</th><th>' + esc(tr('translationEditor.sourceColumn')) + '</th>'
      + state.view.locales.map(function (loc) {
        return '<th>' + esc(langName(loc)) + ' (' + esc(loc.toUpperCase()) + ')</th>';
      }).join('')
      + '</tr>';

    var bodyHtml = '';
    if (state.loading) {
      bodyHtml = '<tr><td colspan="' + (2 + state.view.locales.length) + '" class="tr-empty">' + esc(tr('translationEditor.loading')) + '</td></tr>';
    } else if (!state.rows.length) {
      bodyHtml = '<tr><td colspan="' + (2 + state.view.locales.length) + '" class="tr-empty">' + esc(tr('translationEditor.empty')) + '</td></tr>';
    } else {
      bodyHtml = state.rows.map(function (row, idx) {
        var ruDraft = state.drafts[draftId('ru', row.key)];
        var ruVal = ruDraft ? ruDraft.value : row.ru;
        var ruCell = '<td><button type="button" class="tr-cell-btn" data-tr-edit="' + idx + '" data-locale="ru">'
          + '<span class="tr-cell-text">' + highlightHtml(ruVal, state.view.query) + '</span>'
          + (row.ruModified ? '<span class="tr-cell-badges"><span class="tr-badge tr-badge--ok">' + esc(tr('translationEditor.rowState.modified')) + '</span></span>' : '')
          + '</button></td>';

        var targetCells = state.view.locales.map(function (loc) {
          var cell = row.cells[loc] || { value: null, manual: false, automatic: false, untranslated: true, stale: false };
          var draft = state.drafts[draftId(loc, row.key)];
          var shown = draft ? draft.value : (cell.value || '');
          var textHtml = shown
            ? '<span class="tr-cell-text">' + highlightHtml(shown, state.view.query) + '</span>'
            : '<span class="tr-cell-placeholder">—</span>';
          return '<td><button type="button" class="tr-cell-btn" data-tr-edit="' + idx + '" data-locale="' + esc(loc) + '">'
            + textHtml + renderCellBadges(cell, draft) + '</button></td>';
        }).join('');

        return '<tr data-scroll-key="' + esc(row.key) + '"><td class="tr-key-cell"><span class="tr-key-code">' + highlightHtml(row.key, state.view.query) + '</span></td>'
          + ruCell + targetCells + '</tr>';
      }).join('');
    }

    var from = state.total === 0 ? 0 : ((state.page - 1) * 100) + 1;
    var to = Math.min(state.total, state.page * 100);
    var pagerBtns = '<button type="button" class="tr-page-btn" data-tr-page="' + (state.page - 1) + '"' + (state.page <= 1 ? ' disabled' : '') + '>←</button>'
      + state.window.map(function (item) {
        if (item === 'ellipsis') return '<span class="tr-subtitle">…</span>';
        return '<button type="button" class="tr-page-btn' + (item === state.page ? ' is-active' : '') + '" data-tr-page="' + item + '">' + item + '</button>';
      }).join('')
      + '<button type="button" class="tr-page-btn" data-tr-page="' + (state.page + 1) + '"' + (state.page >= state.totalPages ? ' disabled' : '') + '>→</button>';

    return '<div class="tr-panel">'
      + '<div class="tr-toolbar">'
      + '<input type="search" class="tr-search" id="tr-search-input" value="' + esc(state.view.query) + '" placeholder="' + esc(tr('translationEditor.searchPlaceholder')) + '">'
      + picker
      + '</div>'
      + '<div class="tr-filters" style="margin-top:10px">' + filterBtns + '</div>'
      + (state.view.query ? '<p class="tr-subtitle" style="margin-top:8px">' + esc(tr('translationEditor.searchScope')) + '</p>' : '')
      + '</div>'
      + '<div class="tr-layout">'
      + '<div class="tr-cats-mobile-bar"><button type="button" class="btn btn-outline btn-sm" data-tr-act="toggle-cats">' + esc(tr('translationEditor.sections')) + '</button></div>'
      + '<div class="tr-cats' + (state.catsOpen ? ' is-open' : '') + '">' + catItems + '</div>'
      + '<div class="tr-content">'
      + '<div class="tr-notes"><span>' + esc(tr('translationEditor.sourceNote')) + ' · ' + esc(tr('translationEditor.autoScope')) + '</span>'
      + '<div class="tr-auto-strip">' + autoStrip + '</div></div>'
      + '<div class="tr-table-wrap"><table class="tr-table"><thead>' + thead + '</thead><tbody>' + bodyHtml + '</tbody></table></div>'
      + '<div class="tr-pager"><span>' + esc(tr('translationEditor.range', { from: from, to: to, total: state.total })) + '</span>'
      + '<div class="tr-pager-btns">' + pagerBtns + '</div></div>'
      + '</div></div>';
  }

  function renderStickySave() {
    var count = Object.keys(state.drafts).length;
    if (!count) return '<div class="tr-sticky-save" hidden></div>';
    return '<div class="tr-sticky-save" role="region">'
      + '<strong>' + esc(tr('translationEditor.rowState.draft')) + ': ' + count + '</strong>'
      + '<div class="tr-job-actions">'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="discard-all">' + esc(tr('translationEditor.actions.discard')) + '</button>'
      + '<button type="button" class="btn btn-primary btn-sm" data-tr-act="save-all">' + esc(tr('translationEditor.actions.saveAll', { count: count })) + '</button>'
      + '</div></div>';
  }

  function renderModalInner() {
    if (!state.modal) return '';
    var row = state.rows[state.modal.rowIndex];
    if (!row) return '';
    var locale = state.modal.locale;
    var isRu = locale === 'ru';
    var cell = isRu
      ? { value: row.ru, manual: row.ruModified, stale: false, automatic: false, untranslated: false }
      : (row.cells[locale] || { value: '', manual: false, stale: false, automatic: false, untranslated: true });
    var draft = state.drafts[draftId(locale, row.key)];
    var currentVal = draft ? draft.value : (cell.value || '');
    var placeholders = placeholderList(row.ru);

    var historyHtml = state.modalHistory.length
      ? state.modalHistory.map(function (h) {
        return '<div class="tr-history-item">'
          + '<span><strong>' + esc(h.action === 'reset' ? tr('translationEditor.historyActionReset') : tr('translationEditor.historyActionUpdate')) + '</strong> · '
          + esc(h.userName || (h.automatic ? 'AI' : '—')) + ' · ' + esc(App.formatDateTime(h.createdAt)) + '</span>'
          + (h.after != null ? '<span>' + esc(h.after) + '</span>' : '')
          + '</div>';
      }).join('')
      : '<span class="tr-subtitle">' + esc(tr('translationEditor.noHistory')) + '</span>';

    return '<div class="tr-modal" role="dialog" aria-modal="true">'
      + '<div class="tr-modal-head">'
      + '<div><h3>' + esc(langName(locale)) + ' (' + esc(locale.toUpperCase()) + ')</h3><span class="tr-key-code">' + esc(row.key) + '</span></div>'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-close">' + esc(tr('common.close')) + '</button>'
      + '</div>'
      + '<div class="tr-modal-ref"><strong>RU:</strong> ' + esc(row.ru) + (isRu && row.ruBase !== row.ru ? '<br><span class="tr-modal-hint">' + esc(tr('translationEditor.original', { text: row.ruBase })) + '</span>' : '') + '</div>'
      + (cell.stale ? '<div class="tr-modal-hint">' + esc(tr('translationEditor.staleHint')) + '</div>' : '')
      + '<textarea id="tr-modal-textarea" spellcheck="true">' + esc(currentVal) + '</textarea>'
      + (placeholders.length ? '<div class="tr-modal-hint">' + esc(tr('translationEditor.placeholders', { list: placeholders.map(function (p) { return '{' + p + '}'; }).join(', ') })) + '</div>' : '')
      + (state.modalError ? '<div class="tr-modal-err" role="alert">' + esc(state.modalError) + '</div>' : '')
      + '<div class="tr-modal-actions">'
      + '<div class="tr-modal-actions-group">'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-prev"' + (state.modal.rowIndex <= 0 ? ' disabled' : '') + '>' + esc(tr('translationEditor.actions.prev')) + '</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-next"' + (state.modal.rowIndex >= state.rows.length - 1 ? ' disabled' : '') + '>' + esc(tr('translationEditor.actions.next')) + '</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-copy">' + esc(tr('translationEditor.actions.copyLink')) + '</button>'
      + '</div>'
      + '<div class="tr-modal-actions-group">'
      + (!isRu ? '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-keep">' + esc(tr('translationEditor.actions.keep')) + '</button>' : '')
      + (!isRu ? '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-auto">' + esc(tr('translationEditor.actions.auto')) + '</button>' : '')
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="modal-reset">' + esc(tr('translationEditor.actions.reset')) + '</button>'
      + '<button type="button" class="btn btn-primary btn-sm" data-tr-act="modal-save">' + esc(tr('translationEditor.actions.save')) + '</button>'
      + '<button type="button" class="btn btn-primary btn-sm" data-tr-act="modal-save-next">' + esc(tr('translationEditor.actions.saveNext')) + '</button>'
      + '</div></div>'
      + '<div class="tr-history-list"><strong>' + esc(tr('translationEditor.historyTitle')) + '</strong>' + historyHtml + '</div>'
      + '</div>';
  }

  function renderModalOnly() {
    var wrap = document.getElementById('tr-modal-wrap');
    if (wrap && state.modal) {
      var ta = document.getElementById('tr-modal-textarea');
      var savedVal = ta ? ta.value : null;
      wrap.innerHTML = renderModalInner();
      var taNext = document.getElementById('tr-modal-textarea');
      if (taNext && savedVal !== null) taNext.value = savedVal;
    }
  }

  function renderConfirmModal() {
    if (!state.confirm) return '';
    return '<div class="tr-modal-backdrop" id="tr-confirm-wrap">'
      + '<div class="tr-modal" role="dialog" aria-modal="true" style="width:min(480px,100%)">'
      + '<div class="tr-modal-head"><h3>' + esc(state.confirm.title) + '</h3></div>'
      + '<p class="tr-subtitle">' + esc(state.confirm.text) + '</p>'
      + '<div class="tr-modal-actions" style="justify-content:flex-end">'
      + '<button type="button" class="btn btn-outline btn-sm" data-tr-act="confirm-cancel">' + esc(tr('common.cancel')) + '</button>'
      + '<button type="button" class="btn btn-primary btn-sm" data-tr-act="confirm-ok">' + esc(state.confirm.confirmLabel) + '</button>'
      + '</div></div></div>';
  }

  function render() {
    var root = document.getElementById('translations-root');
    if (!root) return;
    var activeEl = document.activeElement;
    var keepSearchFocus = activeEl && activeEl.id === 'tr-search-input';
    var selStart = keepSearchFocus ? activeEl.selectionStart : null;
    var restore = ViewPosition.capture(root);

    root.innerHTML = '<div class="tr-root" data-no-translate>'
      + '<div class="tr-head"><h1>' + esc(tr('translationEditor.title')) + '</h1>'
      + '<p class="tr-subtitle">' + esc(tr('translationEditor.description')) + '</p></div>'
      + renderLanguagesPanel()
      + renderTranslatorsPanel()
      + renderGlossaryPanel()
      + renderEditor()
      + renderStickySave()
      + '<div class="tr-modal-backdrop" id="tr-modal-wrap"' + (state.modal ? '' : ' hidden') + '>' + renderModalInner() + '</div>'
      + renderAuditModal()
      + renderConfirmModal()
      + '</div>';

    restore();
    if (keepSearchFocus) {
      var nextSearch = document.getElementById('tr-search-input');
      if (nextSearch) {
        nextSearch.focus({ preventScroll: true });
        if (selStart != null) try { nextSearch.setSelectionRange(selStart, selStart); } catch (e) { /* ignore */ }
      }
    }
  }

  async function handleModalSave(goNext) {
    if (!state.modal) return;
    var row = state.rows[state.modal.rowIndex];
    var ta = document.getElementById('tr-modal-textarea');
    if (!row || !ta) return;
    state.modalError = '';
    try {
      await saveSingleCell(state.modal.locale, row.key, ta.value, false);
      App.notify(tr('translationEditor.toasts.saved'), 'success');
      var nextIdx = state.modal.rowIndex + 1;
      var locale = state.modal.locale;
      await fetchList(true);
      if (goNext && nextIdx < state.rows.length) {
        openCellModal(nextIdx, locale);
      } else {
        closeModal();
      }
    } catch (err) {
      state.modalError = errText((err.body && err.body.error) || 'generic', err.body && err.body.expected);
      renderModalOnly();
    }
  }

  function wire() {
    if (state.wired) return;
    state.wired = true;
    var root = document.getElementById('translations-root');
    if (!root) return;

    root.addEventListener('click', function (e) {
      if (e.target && e.target.id === 'tr-modal-wrap' && state.modal) {
        closeModal();
        return;
      }
      if (state.pickerOpen && !e.target.closest('.tr-picker')) {
        state.pickerOpen = false;
        render();
        return;
      }
      var editBtn = e.target.closest('[data-tr-edit]');
      if (editBtn) {
        openCellModal(Number(editBtn.dataset.trEdit), editBtn.dataset.locale);
        return;
      }
      var filterBtn = e.target.closest('[data-tr-filter]');
      if (filterBtn) {
        state.view.filter = filterBtn.dataset.trFilter;
        state.view.page = 1;
        pushHashView(true);
        fetchList(false);
        return;
      }
      var catBtn = e.target.closest('[data-tr-cat]');
      if (catBtn) {
        state.view.section = catBtn.dataset.trCat;
        state.view.page = 1;
        state.catsOpen = false;
        pushHashView(true);
        fetchList(false);
        return;
      }
      var pageBtn = e.target.closest('[data-tr-page]');
      if (pageBtn && !pageBtn.disabled) {
        state.view.page = Number(pageBtn.dataset.trPage);
        pushHashView(true);
        fetchList(false);
        return;
      }
      var actBtn = e.target.closest('[data-tr-act]');
      if (!actBtn) return;
      var act = actBtn.dataset.trAct;
      if (act === 'toggle-panel') { state.panelOpen = !state.panelOpen; render(); }
      else if (act === 'toggle-translators') { state.translatorsOpen = !state.translatorsOpen; if (state.translatorsOpen) loadTranslators().catch(function () {}); else render(); }
      else if (act === 'toggle-glossary') { state.glossaryOpen = !state.glossaryOpen; if (state.glossaryOpen) loadGlossary().catch(function () {}); else render(); }
      else if (act === 'toggle-cats') { state.catsOpen = !state.catsOpen; render(); }
      else if (act === 'toggle-picker') { state.pickerOpen = !state.pickerOpen; render(); }
      else if (act === 'whole-translate') confirmWholeTranslate(actBtn.dataset.locale);
      else if (act === 'batch-indexed') confirmIndexedBatch();
      else if (act === 'quality-audit') openQualityAudit(actBtn.dataset.locale);
      else if (act === 'audit-close') { state.auditModal = null; render(); }
      else if (act === 'glossary-edit') {
        var entry = state.glossary.find(function (g) { return g.id === Number(actBtn.dataset.id); });
        if (!entry) return;
        state.glossaryDraft = { id: entry.id, term: entry.term, note: entry.note, doNotTranslate: entry.doNotTranslate,
          translations: Object.assign({}, entry.translations), expanded: true };
        render();
        document.getElementById('tr-glossary-term').focus();
      } else if (act === 'glossary-cancel') {
        state.glossaryDraft = { translations: {} };
        render();
      } else if (act === 'glossary-delete') {
        App.apiJson('/translations/glossary/' + encodeURIComponent(actBtn.dataset.id), { method: 'DELETE' })
          .then(function (d) {
            state.glossary = d.entries || [];
            App.notify(tr('translationEditor.glossary.deleted'), 'success');
            render();
          })
          .catch(function (err) {
            App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
          });
      }
      else if (act === 'reset-auto') confirmResetAuto(actBtn.dataset.locale);
      else if (act === 'hide-incomplete') hideIncomplete();
      else if (act === 'export-locale') exportLocale(actBtn.dataset.locale);
      else if (act === 'import-locale') {
        var inpFile = document.getElementById('tr-import-file');
        if (inpFile) {
          inpFile.dataset.locale = actBtn.dataset.locale;
          inpFile.value = '';
          inpFile.click();
        }
      } else if (act === 'jump-key') {
        state.auditModal = null;
        var jk = actBtn.dataset.key || '';
        var jloc = actBtn.dataset.locale || '';
        if (jk) {
          state.view.filter = 'all';
          state.view.query = jk;
          state.view.page = 1;
          if (jloc && jloc !== 'ru' && state.view.locales.indexOf(jloc) === -1) {
            state.view.locales = [jloc].concat(state.view.locales).slice(0, MAX_LOCALES);
          }
          pushHashView(true);
          fetchList(false);
        }
      } else if (act === 'job-stop') stopWholeTranslate();
      else if (act === 'job-continue' && state.job) {
        startBatch([state.job.locale].concat(state.job.queue || []), state.job.autoPublish);
      }
      else if (act === 'job-dismiss') {
        if (state.job && state.job.id) {
          state.dismissedJobId = state.job.id;
          writeDismissedJobId(state.job.id);
        }
        state.job = null;
        render();
      }
      else if (act === 'auto-batch') runBatchDrafts(actBtn.dataset.locale);
      else if (act === 'auto-stop') { state.autoRun.stop = true; render(); }
      else if (act === 'save-all') saveAllDrafts();
      else if (act === 'discard-all') { state.drafts = {}; render(); }
      else if (act === 'modal-close') closeModal();
      else if (act === 'modal-save') handleModalSave(false);
      else if (act === 'modal-save-next') handleModalSave(true);
      else if (act === 'modal-prev' && state.modal && state.modal.rowIndex > 0) openCellModal(state.modal.rowIndex - 1, state.modal.locale);
      else if (act === 'modal-next' && state.modal && state.modal.rowIndex < state.rows.length - 1) openCellModal(state.modal.rowIndex + 1, state.modal.locale);
      else if (act === 'modal-copy' && state.modal) {
        var r = state.rows[state.modal.rowIndex];
        var link = location.origin + '/app.html#/translations?q=' + encodeURIComponent(r.key) + '&locales=' + encodeURIComponent(state.view.locales.join(','));
        navigator.clipboard?.writeText(link).catch(function () {});
        App.notify(tr('translationEditor.toasts.linkCopied'), 'success');
      } else if (act === 'modal-keep' && state.modal) {
        var rk = state.rows[state.modal.rowIndex];
        saveSingleCell(state.modal.locale, rk.key, rk.ru, true).then(function () {
          App.notify(tr('translationEditor.toasts.saved'), 'success');
          fetchList(true);
          closeModal();
        }).catch(function (err) {
          state.modalError = errText((err.body && err.body.error) || 'generic');
          renderModalOnly();
        });
      } else if (act === 'modal-reset' && state.modal) {
        var rr = state.rows[state.modal.rowIndex];
        saveSingleCell(state.modal.locale, rr.key, '', false).then(function () {
          App.notify(tr('translationEditor.toasts.reset'), 'success');
          fetchList(true);
          closeModal();
        }).catch(function (err) {
          state.modalError = errText((err.body && err.body.error) || 'generic');
          renderModalOnly();
        });
      } else if (act === 'modal-auto' && state.modal) {
        var ra = state.rows[state.modal.rowIndex];
        App.apiJson('/translations/auto', {
          method: 'POST',
          body: { locale: state.modal.locale, keys: [ra.key] },
        }).then(function (res) {
          var val = res.accepted && res.accepted[ra.key];
          var ta = document.getElementById('tr-modal-textarea');
          if (val && ta) {
            ta.value = val;
            state.drafts[draftId(state.modal.locale, ra.key)] = { locale: state.modal.locale, key: ra.key, value: val };
            App.notify(tr('translationEditor.toasts.autoDone', { count: 1 }), 'success');
          } else {
            state.modalError = tr('translationEditor.toasts.autoRejected', { count: 1 });
            renderModalOnly();
          }
        }).catch(function (err) {
          state.modalError = errText((err.body && err.body.error) || 'ai_failed');
          renderModalOnly();
        });
      } else if (act === 'confirm-cancel') { state.confirm = null; render(); }
      else if (act === 'confirm-ok') {
        var fn = state.confirm && state.confirm.onConfirm;
        state.confirm = null;
        render();
        if (fn) fn();
      } else if (act === 'revoke-translator') {
        App.apiJson('/translations/translators', {
          method: 'POST',
          body: { login: actBtn.dataset.login, enabled: false },
        }).then(function (d) {
          state.translators = d.translators || [];
          App.notify(tr('translationEditor.translators.revoked'), 'success');
          render();
        }).catch(function (err) {
          App.notify(errText((err.body && err.body.error) || 'generic'), 'error');
        });
      }
    });

    root.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'tr-import-file') {
        var file = e.target.files && e.target.files[0];
        var impLocale = e.target.dataset.locale;
        e.target.value = '';
        if (file && impLocale) importLocaleFile(impLocale, file);
        return;
      }
      var vis = e.target.closest('[data-tr-vis]');
      if (vis) { toggleLocaleVisibility(vis.dataset.trVis, vis.checked); return; }
      var nightly = e.target.closest('[data-tr-nightly]');
      if (nightly) { toggleNightly(nightly.checked); return; }
      var autoPub = e.target.closest('[data-tr-autopublish]');
      if (autoPub) { state.autoPublishReady = Boolean(autoPub.checked); return; }
      var pick = e.target.closest('[data-tr-pick]');
      if (pick) {
        var code = pick.dataset.trPick;
        var next = state.view.locales.slice();
        if (pick.checked) {
          if (next.indexOf(code) === -1 && next.length < MAX_LOCALES) next.push(code);
        } else {
          if (next.length <= 1) { pick.checked = true; return; }
          next = next.filter(function (c) { return c !== code; });
        }
        state.view.locales = next;
        state.view.page = 1;
        pushHashView(true);
        fetchList(false);
      }
    });

    root.addEventListener('input', function (e) {
      if (e.target.closest('#tr-glossary-form')) {
        var draft = state.glossaryDraft;
        draft.expanded = document.querySelector('.tr-glossary-locales').open;
        if (e.target.id === 'tr-glossary-term') draft.term = e.target.value;
        if (e.target.id === 'tr-glossary-note') draft.note = e.target.value;
        if (e.target.id === 'tr-glossary-dnt') draft.doNotTranslate = e.target.checked;
        if (e.target.dataset.glossaryLang) draft.translations[e.target.dataset.glossaryLang] = e.target.value.trim();
      }
      if (e.target.id === 'tr-search-input') {
        clearTimeout(state.searchTimer);
        var val = e.target.value;
        state.searchTimer = setTimeout(function () {
          state.view.query = val.trim();
          state.view.page = 1;
          pushHashView(true);
          fetchList(false);
        }, 300);
      }
    });

    root.addEventListener('submit', function (e) {
      if (e.target.id === 'tr-translator-form') {
        e.preventDefault();
        var inp = document.getElementById('tr-translator-input');
        var login = inp ? inp.value.trim() : '';
        if (!login) return;
        App.apiJson('/translations/translators', { method: 'POST', body: { login: login, enabled: true } })
          .then(function (d) {
            state.translators = d.translators || [];
            App.notify(tr('translationEditor.translators.granted'), 'success');
            render();
          })
          .catch(function (err) {
            App.notify(errText((err.body && err.body.error) || 'user_not_found'), 'error');
          });
      } else if (e.target.id === 'tr-glossary-form') {
        e.preventDefault();
        var draft = state.glossaryDraft;
        if (!draft.term?.trim()) return;
        App.apiJson('/translations/glossary', {
          method: 'POST',
          body: {
            id: draft.id > 0 ? draft.id : undefined,
            term: draft.term.trim(),
            doNotTranslate: Boolean(draft.doNotTranslate),
            translations: draft.translations,
            note: draft.note || null,
          },
        }).then(function (d) {
          state.glossaryDraft = { translations: {} };
          state.glossary = d.entries || [];
          App.notify(tr('translationEditor.glossary.saved'), 'success');
          render();
        }).catch(function (err) {
          App.notify(errText((err.body && err.body.error) || 'bad_request'), 'error');
        });
      }
    });

    document.addEventListener('keydown', function (e) {
      if (!state.modal) return;
      if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
      else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); handleModalSave(false); }
      else if (e.altKey && e.key === 'ArrowUp' && state.modal.rowIndex > 0) { e.preventDefault(); openCellModal(state.modal.rowIndex - 1, state.modal.locale); }
      else if (e.altKey && e.key === 'ArrowDown' && state.modal.rowIndex < state.rows.length - 1) { e.preventDefault(); openCellModal(state.modal.rowIndex + 1, state.modal.locale); }
    });
  }

  window.Translations = {
    open() {
      state.active = true;
      parseHashView();
      wire();
      window.SfI18n.ready().then(function () {
        if (location.hash.split('?')[0] === '#/translations') fetchList(false);
      });
    },
    leave() {
      state.active = false;
      state.listRequest++;
      state.loading = false;
      clearTimeout(state.searchTimer);
      clearTimeout(state.pollTimer);
    },
  };
})();
