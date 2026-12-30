/* global App */
/* Общий клиентский рантайм языков и валют ScanFlow (сайт, кабинет, /m/). */
(function () {
  'use strict';

  var SITE_COOKIE = 'scanflow.site-locale';
  var PENDING_COOKIE = 'scanflow.pending-locale';
  var CURRENCY_COOKIE = 'scanflow.currency';
  var STORAGE_KEY = 'sf-locale-sync';
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, CODE: 1, PRE: 1, NOSCRIPT: 1, TEXTAREA: 1, INPUT: 1, SVG: 1 };
  var ATTRS = ['placeholder', 'title', 'aria-label', 'data-tip'];
  var CURRENCIES = ['RUB', 'EUR', 'USD', 'KZT', 'BYN', 'UZS', 'KGS', 'TJS', 'AMD', 'AZN', 'TMT', 'MDL', 'RON', 'PLN'];
  var SYMBOLS = { RUB: '₽', EUR: '€', USD: '$', KZT: '₸', AMD: '֏', AZN: '₼', PLN: 'zł' };
  var HOME_SYMBOLS = { be: 'Br', uz: 'so‘m', ky: 'сом', tg: 'сомонӣ', ro: 'lei' };

  function readCookie(name) {
    var parts = (document.cookie || '').split(';');
    var prefix = name + '=';
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (p.indexOf(prefix) === 0) {
        try { return decodeURIComponent(p.slice(prefix.length)); } catch (e) { return p.slice(prefix.length); }
      }
    }
    return '';
  }

  function writeCookie(name, value, maxAgeSec) {
    var secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = name + '=' + encodeURIComponent(value) + '; Path=/; Max-Age=' + (maxAgeSec || 31536000) + '; SameSite=Lax' + secure;
  }

  function normText(s) {
    return String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function readBalanced(str, open) {
    var depth = 0;
    for (var i = open; i < str.length; i++) {
      if (str[i] === '{') depth++;
      else if (str[i] === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function parseBranches(body) {
    var map = {};
    var i = 0;
    while (i < body.length) {
      while (i < body.length && /\s/.test(body[i])) i++;
      if (i >= body.length) break;
      var kStart = i;
      while (i < body.length && !/[\s{]/.test(body[i])) i++;
      var key = body.slice(kStart, i);
      while (i < body.length && /\s/.test(body[i])) i++;
      if (body[i] !== '{') return null;
      var end = readBalanced(body, i);
      if (end === -1) return null;
      map[key] = body.slice(i + 1, end);
      i = end + 1;
    }
    return map;
  }

  function formatIcu(msg, params, formatTag) {
    if (!params) return msg;
    var out = '';
    for (var i = 0; i < msg.length; i++) {
      if (msg[i] !== '{') { out += msg[i]; continue; }
      var end = readBalanced(msg, i);
      if (end === -1) { out += msg[i]; continue; }
      var inner = msg.slice(i + 1, end).trim();
      var c1 = inner.indexOf(',');
      if (c1 === -1) {
        out += params[inner] == null ? '{' + inner + '}' : String(params[inner]);
      } else {
        var name = inner.slice(0, c1).trim();
        var rest = inner.slice(c1 + 1);
        var c2 = rest.indexOf(',');
        var kind = (c2 === -1 ? rest : rest.slice(0, c2)).trim();
        var val = params[name];
        if ((kind === 'plural' || kind === 'selectordinal') && c2 !== -1) {
          var branches = parseBranches(rest.slice(c2 + 1));
          if (branches) {
            var num = Number(val || 0);
            var cat = 'other';
            try {
              cat = new Intl.PluralRules(formatTag, { type: kind === 'selectordinal' ? 'ordinal' : 'cardinal' }).select(num);
            } catch (e) { /* fallback other */ }
            var chosen = branches['=' + num] || branches[cat] || branches.other || '';
            var fNum = String(num);
            try { fNum = new Intl.NumberFormat(formatTag).format(num); } catch (e) { /* ignore */ }
            out += formatIcu(chosen.replace(/#/g, fNum), params, formatTag);
          } else {
            out += '{' + inner + '}';
          }
        } else if (kind === 'select' && c2 !== -1) {
          var sBranches = parseBranches(rest.slice(c2 + 1));
          if (sBranches) {
            var pick = sBranches[String(val == null ? '' : val)] || sBranches.other || '';
            out += formatIcu(pick, params, formatTag);
          } else {
            out += '{' + inner + '}';
          }
        } else if (kind === 'number' && val != null) {
          try { out += new Intl.NumberFormat(formatTag).format(Number(val)); } catch (e) { out += String(val); }
        } else {
          out += val == null ? '{' + inner + '}' : String(val);
        }
      }
      i = end;
    }
    return out;
  }

  var state = {
    mode: 'public',
    locale: 'ru',
    format: 'ru-RU',
    currency: 'RUB',
    defaultCurrency: 'RUB',
    offered: ['ru'],
    names: { ru: 'Русский' },
    messages: {},
    textMap: {},
    rates: null,
    observer: null,
    applying: false,
    personalSelects: [],
    readyPromise: null,
    listeners: [],
  };

  function hasSkipAncestor(node) {
    var cur = node.nodeType === 1 ? node : node.parentElement;
    while (cur) {
      if (SKIP_TAGS[cur.tagName] || cur.hasAttribute('data-no-translate') || cur.isContentEditable) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  var lastTranslation = new WeakMap();

  function translateTextNode(node) {
    if (!node || node.nodeType !== 3 || !node.nodeValue || hasSkipAncestor(node)) return;
    var raw = node.nodeValue;
    if (lastTranslation.get(node) === raw) return;
    var clean = normText(raw);
    if (!clean || !/[А-Яа-яЁё]/.test(clean)) return;
    var tr = state.textMap[clean];
    if (!tr || tr === clean) return;
    var lead = (raw.match(/^\s*/) || [''])[0];
    var trail = (raw.match(/\s*$/) || [''])[0];
    lastTranslation.set(node, lead + tr + trail);
    node.nodeValue = lead + tr + trail;
  }

  function translateElementAttrs(el) {
    if (!el || el.nodeType !== 1) return;
    // У полей переводим только подписи, пользовательское содержимое не трогаем.
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.hasAttribute('data-no-translate') || (el.parentElement && hasSkipAncestor(el.parentElement))) return;
    } else if (hasSkipAncestor(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var attr = ATTRS[i];
      var val = el.getAttribute(attr);
      if (!val || !/[А-Яа-яЁё]/.test(val)) continue;
      var tr = state.textMap[normText(val)];
      if (tr && tr !== val) el.setAttribute(attr, tr);
    }
  }

  function translateTree(root) {
    if (!root || !state.hasTextMap) return;
    state.applying = true;
    try {
      if (root.nodeType === 3) {
        translateTextNode(root);
        return;
      }
      if (root.nodeType === 1) translateElementAttrs(root);
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        if (node.nodeType === 3) translateTextNode(node);
        else translateElementAttrs(node);
      }
    } finally {
      state.applying = false;
    }
  }

  function ensureObserver() {
    if (state.observer || typeof MutationObserver === 'undefined' || !document.body) return;
    state.observer = new MutationObserver(function (mutations) {
      if (state.applying || !state.hasTextMap) return;
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'childList') {
          for (var j = 0; j < m.addedNodes.length; j++) translateTree(m.addedNodes[j]);
        } else if (m.type === 'characterData') {
          translateTextNode(m.target);
        }
      }
    });
    state.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function applyBundle(bundle) {
    if (!bundle) return;
    state.locale = bundle.locale || 'ru';
    state.format = bundle.format || 'ru-RU';
    state.defaultCurrency = bundle.currency || 'RUB';
    state.offered = Array.isArray(bundle.offered) ? bundle.offered : ['ru'];
    state.names = bundle.names || { ru: 'Русский' };
    state.messages = bundle.messages || {};
    state.textMap = bundle.textMap || {};
    state.hasTextMap = Object.keys(state.textMap).length > 0;
    document.documentElement.lang = state.locale;
    try {
      var savedCur = readCookie(CURRENCY_COOKIE);
      var parts = savedCur.split(':');
      state.currency = (parts[0] === state.locale && CURRENCIES.indexOf(parts[1]) !== -1) ? parts[1] : state.defaultCurrency;
    } catch (e) {
      state.currency = state.defaultCurrency;
    }
  }

  function fetchBundle(locale, scope) {
    var qs = 'locale=' + encodeURIComponent(locale || 'ru');
    if (scope) qs += '&scope=' + encodeURIComponent(scope) + '&textMap=1';
    return fetch('/api/i18n/bundle?' + qs, { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
  }

  function currencySymbol(code) {
    if (SYMBOLS[code]) return SYMBOLS[code];
    if (state.defaultCurrency === code && HOME_SYMBOLS[state.locale]) return HOME_SYMBOLS[state.locale];
    return code;
  }

  function formatEstimate(amount, currency) {
    var cur = currency || state.currency || 'RUB';
    var digits = amount !== 0 && Math.abs(amount) < 100 ? 2 : 0;
    var num;
    try {
      num = new Intl.NumberFormat(state.format, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
    } catch (e) {
      num = String(Math.round(amount));
    }
    var sym = currencySymbol(cur);
    var prefixed = (state.locale === 'en' && sym.length === 1) || (state.locale === 'nl' && sym === '€');
    var body = !prefixed ? (num + '\u00a0' + sym) : (state.locale === 'en' ? (sym + num) : (sym + '\u00a0' + num));
    return (amount === 0 ? '' : '≈\u00a0') + body;
  }

  function fetchRates() {
    if (state.rates) return Promise.resolve(state.rates);
    return fetch('/api/i18n/currency?locale=' + encodeURIComponent(state.locale), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data) state.rates = data;
        return data;
      })
      .catch(function () { return null; });
  }

  function estimateFromRub(rubAmount, currency) {
    var cur = currency || state.currency || 'RUB';
    if (cur === 'RUB' || !state.rates || !state.rates.available || !state.rates.perRub) return null;
    var rate = state.rates.perRub[cur];
    if (!rate || !(rate > 0)) return null;
    return formatEstimate(rubAmount * rate, cur);
  }

  function bindPublicSwitchers() {
    var switches = document.querySelectorAll('[data-sf-lang-switch]');
    if (!switches.length) return;

    function closeAll(except) {
      switches.forEach(function (sw) {
        if (sw === except) return;
        var btn = sw.querySelector('.sf-lang__btn');
        var menu = sw.querySelector('.sf-lang__menu');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        if (menu) menu.hidden = true;
      });
    }

    switches.forEach(function (sw) {
      var btn = sw.querySelector('.sf-lang__btn');
      var menu = sw.querySelector('.sf-lang__menu');
      if (!btn || !menu || btn.dataset.sfBound) return;
      btn.dataset.sfBound = '1';

      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = btn.getAttribute('aria-expanded') !== 'true';
        closeAll(sw);
        btn.setAttribute('aria-expanded', String(open));
        menu.hidden = !open;
        if (open) {
          var active = menu.querySelector('.is-active') || menu.querySelector('a');
          if (active) active.focus({ preventScroll: true });
        }
      });

      menu.addEventListener('click', function (e) {
        var link = e.target.closest('[data-sf-lang-pick]');
        if (!link) return;
        var targetLocale = link.getAttribute('data-sf-lang-pick');
        if (targetLocale) {
          writeCookie(SITE_COOKIE, targetLocale);
          writeCookie(PENDING_COOKIE, targetLocale, 7 * 86400);
          try { localStorage.setItem(STORAGE_KEY, targetLocale + ':' + Date.now()); } catch (err) { /* ignore */ }
          try {
            if (window.SF_SITE && window.SF_SITE.metrika && typeof window.ym === 'function') {
              window.ym(window.SF_SITE.metrika, 'reachGoal', 'locale_switch', { from: state.locale, to: targetLocale });
            }
          } catch (err) { /* ignore */ }
        }
        var href = link.getAttribute('href');
        if (href && (location.search || location.hash)) {
          e.preventDefault();
          location.assign(href + location.search + location.hash);
        }
      });
    });

    document.addEventListener('click', function () { closeAll(null); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAll(null);
    });
  }

  function enhancePublicPricing() {
    var pricing = document.getElementById('pricing');
    if (!pricing || state.locale === 'ru') return;
    fetchRates().then(function (data) {
      if (!data || !data.available || !data.perRub) return;
      var container = pricing.querySelector('.container') || pricing;
      var plans = pricing.querySelector('.plans');
      var priceEls = pricing.querySelectorAll('[data-plan-rub], .plan__price, .price-val');

      function applyEstimates() {
        priceEls.forEach(function (el) {
          var prev = el.querySelector('.sf-price-approx');
          if (prev) prev.remove();
          var rub;
          if (el.dataset.sfRub !== undefined) {
            rub = Number(el.dataset.sfRub);
          } else {
            var rubAttr = el.getAttribute('data-plan-rub');
            rub = rubAttr ? Number(rubAttr) : NaN;
            if (Number.isNaN(rub)) {
              var m = (el.textContent || '').replace(/[\s\u00a0]/g, '').match(/(\d+(?:[.,]\d+)?)/);
              rub = m ? Number(m[1].replace(',', '.')) : NaN;
            }
            if (isFinite(rub)) el.dataset.sfRub = String(rub);
          }
          if (!(rub > 0) || state.currency === 'RUB') return;
          var approx = estimateFromRub(rub, state.currency);
          if (!approx) return;
          var span = document.createElement('span');
          span.className = 'sf-price-approx';
          span.setAttribute('data-no-translate', '');
          span.textContent = approx;
          el.appendChild(span);
        });
      }

      function renderBar() {
        var bar = container.querySelector('.sf-currency-bar');
        if (!bar) {
          bar = document.createElement('div');
          bar.className = 'sf-currency-bar';
          bar.setAttribute('data-no-translate', '');
          if (plans && plans.parentElement === container) {
            container.insertBefore(bar, plans);
          } else {
            container.appendChild(bar);
          }
        }
        bar.innerHTML = '';
        var label = document.createElement('label');
        label.appendChild(document.createTextNode(SfI18n.t('currency.label', null, 'Валюта показа') + ' '));
        var select = document.createElement('select');
        select.className = 'sf-currency-select';
        select.setAttribute('aria-label', SfI18n.t('currency.label', null, 'Валюта показа'));
        CURRENCIES.forEach(function (code) {
          var opt = document.createElement('option');
          opt.value = code;
          opt.textContent = code;
          if (code === state.currency) opt.selected = true;
          select.appendChild(opt);
        });
        select.addEventListener('change', function () {
          SfI18n.setCurrency(select.value);
          renderBar();
          applyEstimates();
        });
        label.appendChild(select);
        bar.appendChild(label);
        if (state.currency !== 'RUB') {
          var note = document.createElement('span');
          note.textContent = SfI18n.t('currency.rateNotice', { date: data.date || '' });
          bar.appendChild(note);
        }
      }

      function applyCalcEstimate() {
        var calcMoney = document.querySelector('[data-out="saved-money"]');
        if (!calcMoney) return;
        var parent = calcMoney.parentElement;
        if (!parent) return;
        var prev = parent.querySelector('.sf-price-approx');
        if (prev) prev.remove();
        if (state.currency === 'RUB') return;
        var num = Number((calcMoney.textContent || '').replace(/[^\d.,]/g, '').replace(',', '.'));
        if (!(num > 0)) return;
        var approx = estimateFromRub(num, state.currency);
        if (!approx) return;
        var span = document.createElement('span');
        span.className = 'sf-price-approx';
        span.setAttribute('data-no-translate', '');
        span.textContent = approx;
        parent.appendChild(span);
      }

      var calcSection = document.getElementById('calc') || document.querySelector('.calc');
      if (calcSection && !calcSection.dataset.sfCalcBound) {
        calcSection.dataset.sfCalcBound = '1';
        calcSection.addEventListener('input', function () { setTimeout(applyCalcEstimate, 0); });
        calcSection.addEventListener('change', function () { setTimeout(applyCalcEstimate, 0); });
      }

      renderBar();
      applyEstimates();
      applyCalcEstimate();
    });
  }

  function maybeShowLanguageBanner() {
    if (state.mode !== 'public' || state.locale !== 'ru') return;
    if (readCookie(PENDING_COOKIE)) return;
    try {
      if (localStorage.getItem('sf-lang-banner-dismissed') === '1') return;
    } catch (e) { return; }
    var langs = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : (navigator.language ? [navigator.language] : []);
    var suggested = null;
    for (var i = 0; i < langs.length; i++) {
      var code = String(langs[i] || '').toLowerCase().split('-')[0];
      if (code === 'ru') return;
      if (code && state.offered.indexOf(code) !== -1 && code !== 'ru') {
        suggested = code;
        break;
      }
    }
    if (!suggested) return;
    var basePath = (window.SF_I18N_BOOT && window.SF_I18N_BOOT.basePath) || '/';
    var targetHref = '/' + suggested + (basePath === '/' ? '' : basePath) + location.search + location.hash;
    var langName = (state.names && state.names[suggested]) || suggested.toUpperCase();

    var bar = document.createElement('div');
    bar.className = 'sf-lang-suggest';
    bar.setAttribute('role', 'region');
    bar.setAttribute('data-no-translate', '');
    bar.innerHTML = '<span></span><div class="sf-lang-suggest__actions">'
      + '<a class="sf-lang-suggest__go"></a><button type="button" class="sf-lang-suggest__stay"></button></div>';
    bar.querySelector('span').textContent = SfI18n.t('language.suggestText', { language: langName }, 'Переключить сайт на ' + langName + '?');
    bar.querySelector('.sf-lang-suggest__go').href = targetHref;
    bar.querySelector('.sf-lang-suggest__go').textContent = SfI18n.t('language.suggestSwitch', null, 'Перейти');
    bar.querySelector('.sf-lang-suggest__stay').textContent = SfI18n.t('language.suggestStay', null, 'Остаться на русском');
    bar.querySelector('.sf-lang-suggest__go').addEventListener('click', function () {
      writeCookie(SITE_COOKIE, suggested);
      writeCookie(PENDING_COOKIE, suggested, 7 * 86400);
    });
    bar.querySelector('.sf-lang-suggest__stay').addEventListener('click', function () {
      try { localStorage.setItem('sf-lang-banner-dismissed', '1'); } catch (e) { /* ignore */ }
      bar.remove();
    });
    document.body.appendChild(bar);
  }

  function maybeInitDebugMode() {
    var active = false;
    try {
      var sp = new URLSearchParams(location.search);
      if (sp.get('i18n_debug') === '1') {
        sessionStorage.setItem('sf-i18n-debug', '1');
        active = true;
      } else if (sp.get('i18n_debug') === '0') {
        sessionStorage.removeItem('sf-i18n-debug');
        active = false;
      } else {
        active = sessionStorage.getItem('sf-i18n-debug') === '1';
      }
    } catch (e) { return; }
    if (!active) return;

    function scan() {
      if (!active) return;
      var translated = 0;
      var untranslated = 0;
      var cyr = /[А-Яа-яЁё]{3,}/;
      var skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, SVG: 1 };
      document.querySelectorAll('.sf-i18n-untranslated').forEach(function (el) {
        el.classList.remove('sf-i18n-untranslated');
      });
      if (state.locale !== 'ru' && document.body) {
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        var node;
        while ((node = walker.nextNode())) {
          var parent = node.parentElement;
          if (!parent || skipTags[parent.tagName] || parent.closest('[data-no-translate], .sf-i18n-debug-bar')) continue;
          var txt = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (txt.length < 3) continue;
          if (cyr.test(txt)) {
            untranslated++;
            parent.classList.add('sf-i18n-untranslated');
            parent.setAttribute('data-sf-untranslated', txt.slice(0, 80));
            if (!parent.getAttribute('title')) {
              parent.setAttribute('title', SfI18n.t('debug.hintUntranslated', null, 'Нет перевода — Alt+клик откроет редактор'));
            }
          } else {
            translated++;
          }
        }
      }

      var bar = document.getElementById('sf-i18n-debug-bar');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'sf-i18n-debug-bar';
        bar.className = 'sf-i18n-debug-bar';
        bar.setAttribute('data-no-translate', '');
        document.body.appendChild(bar);
        document.addEventListener('click', function (ev) {
          if (!ev.altKey) return;
          var target = ev.target && ev.target.closest ? ev.target.closest('.sf-i18n-untranslated') : null;
          if (!target) return;
          ev.preventDefault();
          ev.stopPropagation();
          var q = target.getAttribute('data-sf-untranslated') || '';
          window.open('/app.html#/translations?q=' + encodeURIComponent(q) + '&locales=' + encodeURIComponent(state.locale), '_blank');
        }, true);
      }
      bar.innerHTML = '<strong></strong><span></span><a target="_blank" rel="noopener"></a>'
        + '<button type="button" id="sf-i18n-debug-exit"></button>';
      bar.querySelector('strong').textContent = SfI18n.t('debug.badge', null, 'Режим отладки i18n');
      bar.querySelector('span').textContent = SfI18n.t('debug.stats', { locale: state.locale.toUpperCase(), translated: translated, untranslated: untranslated });
      bar.querySelector('a').href = '/app.html#/translations?locales=' + encodeURIComponent(state.locale === 'ru' ? 'en' : state.locale);
      bar.querySelector('a').textContent = SfI18n.t('debug.openEditor', null, 'Открыть переводы');
      var exitBtn = document.getElementById('sf-i18n-debug-exit');
      if (exitBtn) {
        exitBtn.textContent = SfI18n.t('debug.exit', null, 'Выйти');
        exitBtn.onclick = function () {
          active = false;
          try { sessionStorage.removeItem('sf-i18n-debug'); } catch (e) { /* ignore */ }
          document.querySelectorAll('.sf-i18n-untranslated').forEach(function (el) { el.classList.remove('sf-i18n-untranslated'); });
          bar.remove();
        };
      }
    }

    setTimeout(scan, 400);
    window.addEventListener('hashchange', function () { setTimeout(scan, 500); });
  }

  function enhanceCabinetBillingCurrency() {
    if (state.mode !== 'cabinet') return;
    fetchRates().then(function (data) {
      if (!data || !data.available || !data.perRub) return;
      function decorate() {
        var billing = document.getElementById('billing-page') || document.querySelector('[data-page="billing"]');
        if (!billing) return;
        billing.querySelectorAll('[data-plan-rub], .billing-price, .plan-price').forEach(function (el) {
          var prev = el.querySelector('.sf-price-approx');
          if (prev) prev.remove();
          if (state.currency === 'RUB') return;
          var rawRub = el.dataset.sfRub !== undefined
            ? Number(el.dataset.sfRub)
            : Number((el.textContent || '').replace(/[\s\u00a0]/g, '').replace(/[^\d.]/g, ''));
          if (isFinite(rawRub) && rawRub > 0) {
            el.dataset.sfRub = String(rawRub);
            var approx = estimateFromRub(rawRub, state.currency);
            if (approx) {
              var s = document.createElement('span');
              s.className = 'sf-price-approx';
              s.setAttribute('data-no-translate', '');
              s.textContent = approx;
              el.appendChild(s);
            }
          }
        });
      }
      decorate();
      window.addEventListener('hashchange', function () { setTimeout(decorate, 300); });
      SfI18n.onChange(decorate);
    });
  }

  function syncPersonalSelects() {
    state.personalSelects = state.personalSelects.filter(function (sel) { return sel.isConnected; });
    state.personalSelects.forEach(function (sel) {
      if (!sel || !sel.isConnected) return;
      var wanted = state.offered || ['ru'];
      var currentSig = Array.from(sel.options).map(function (o) { return o.value; }).join(',');
      if (currentSig !== wanted.join(',')) {
        sel.innerHTML = '';
        wanted.forEach(function (code) {
          var opt = document.createElement('option');
          opt.value = code;
          opt.textContent = (state.names && state.names[code]) || code;
          sel.appendChild(opt);
        });
      }
      sel.value = state.locale;
    });
  }

  function emitChange() {
    syncPersonalSelects();
    state.listeners.forEach(function (fn) {
      try { fn(state.locale); } catch (e) { /* ignore */ }
    });
  }

  var SfI18n = {
    get locale() { return state.locale; },
    get format() { return state.format; },
    get currency() { return state.currency; },
    get offered() { return state.offered.slice(); },
    get names() { return Object.assign({}, state.names); },
    get rates() { return state.rates; },

    t(key, params, fallback) {
      var tpl = Object.prototype.hasOwnProperty.call(state.messages, key)
        ? state.messages[key]
        : (fallback !== undefined ? fallback : key);
      return formatIcu(tpl, params, state.format);
    },

    formatNumber(val, opts) {
      var n = Number(val);
      if (!isFinite(n)) return '—';
      try { return new Intl.NumberFormat(state.format, opts).format(n); } catch (e) { return String(n); }
    },

    formatDate(dateStr, opts) {
      if (!dateStr) return '—';
      var d = dateStr instanceof Date ? dateStr : new Date(dateStr);
      if (isNaN(d.getTime())) return String(dateStr);
      try { return d.toLocaleDateString(state.format, opts); } catch (e) { return String(dateStr); }
    },

    formatDateTime(dateStr, opts) {
      if (!dateStr) return '—';
      var d = dateStr instanceof Date ? dateStr : new Date(String(dateStr).replace(' ', 'T'));
      if (isNaN(d.getTime())) return String(dateStr);
      try {
        return d.toLocaleString(state.format, opts || {
          day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      } catch (e) {
        return String(dateStr);
      }
    },

    formatMoney(val) {
      if (val == null) return '—';
      return this.formatNumber(val, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    },

    formatQty(val) {
      if (val == null) return '—';
      var n = Number(val);
      if (!isFinite(n)) return '—';
      return this.formatNumber(n, { maximumFractionDigits: 3 });
    },

    currencySymbol: currencySymbol,
    currencies: function () { return CURRENCIES.slice(); },
    fetchRates: fetchRates,
    estimateFromRub: estimateFromRub,

    setCurrency(code) {
      if (CURRENCIES.indexOf(code) === -1) return;
      state.currency = code;
      writeCookie(CURRENCY_COOKIE, state.locale + ':' + code);
      emitChange();
    },

    updateOfferedLanguages(languages) {
      var offered = languages.filter(function (l) { return l.visible || l.locale === state.locale || l.locale === 'ru'; });
      if (!offered.length) return;
      state.offered = offered.map(function (l) { return l.locale; });
      state.names = Object.fromEntries(offered.map(function (l) { return [l.locale, l.name]; }));
      syncPersonalSelects();
    },

    onChange(fn) {
      if (typeof fn === 'function') state.listeners.push(fn);
    },

    ready() {
      return state.readyPromise || Promise.resolve();
    },

    init(mode, profile) {
      state.mode = mode || 'public';
      if (window.SF_I18N_BOOT && state.mode === 'public') {
        applyBundle(window.SF_I18N_BOOT);
        bindPublicSwitchers();
        enhancePublicPricing();
        maybeShowLanguageBanner();
        maybeInitDebugMode();
        state.readyPromise = Promise.resolve();
        return state.readyPromise;
      }

      // Перевод DOM однонаправленный. Дожидаемся профиля до первого перевода,
      // чтобы язык из cookie не подменил сохранённый выбор пользователя.
      state.readyPromise = Promise.resolve(profile).catch(function () { return null; }).then(async function (res) {
        var user = res && res.data;
        var initialLocale = (user && user.locale) || readCookie(SITE_COOKIE) || 'ru';
        if (user && user.locale) writeCookie(SITE_COOKIE, user.locale);
        var bundle = await fetchBundle(initialLocale, state.mode);
        if (bundle) {
          applyBundle(bundle);
          if (user && CURRENCIES.indexOf(user.currency_pref) !== -1) state.currency = user.currency_pref;
          if (state.hasTextMap) {
            translateTree(document.body);
            ensureObserver();
          }
        }
        enhanceCabinetBillingCurrency();
        maybeInitDebugMode();
        emitChange();
      });

      window.addEventListener('storage', function (e) {
        if (e.key === STORAGE_KEY && e.newValue) {
          var nextLoc = e.newValue.split(':')[0];
          if (nextLoc && nextLoc !== state.locale && state.mode !== 'public') {
            if (typeof SessionView !== 'undefined') SessionView.leave();
            location.reload();
          }
        }
      });

      return state.readyPromise;
    },

    /** Применяет язык текущего пользователя (вызывается из профиля / при входе). */
    syncFromUser(locale) {
      if (!locale || locale === state.locale) return Promise.resolve();
      writeCookie(SITE_COOKIE, locale);
      if (state.mode === 'public') return Promise.resolve();
      return fetchBundle(locale, state.mode).then(function (bundle) {
        if (!bundle) return;
        applyBundle(bundle);
        if (state.hasTextMap) {
          translateTree(document.body);
          ensureObserver();
        }
        emitChange();
      });
    },

    /** Сохраняет выбор языка в аккаунт (если вошёл) + cookie, затем перезагружает страницу для чистого перевода. */
    setUserLocale(locale, opts) {
      var o = opts || {};
      var hasKey = false;
      try { hasKey = Boolean(window.App && window.App.apiKey); } catch (e) { hasKey = false; }
      var savePromise = hasKey
        ? window.App.apiJson('/profile/locale', { method: 'PATCH', body: { locale: locale } })
        : Promise.resolve();

      return savePromise.then(function () {
        writeCookie(SITE_COOKIE, locale);
        writeCookie(PENDING_COOKIE, hasKey ? '' : locale, hasKey ? -1 : 7 * 86400);
        try { localStorage.setItem(STORAGE_KEY, locale + ':' + Date.now()); } catch (e) { /* ignore */ }
        if (!o.noReload) {
          if (typeof SessionView !== 'undefined') SessionView.leave();
          location.reload();
          return;
        }
        return SfI18n.syncFromUser(locale);
      }).catch(function (err) {
        if (window.App && window.App.notify) {
          window.App.notify(SfI18n.t('language.saveFailed', null, 'Не удалось сохранить язык'), 'error');
        }
        throw err;
      });
    },

    /** Монтирует `<select>` выбора языка в заданный контейнер. */
    mountPersonalSelect(container, opts) {
      var el = typeof container === 'string' ? document.getElementById(container) : container;
      if (!el) return null;
      var o = opts || {};
      el.setAttribute('data-no-translate', '');
      el.innerHTML = '';

      var wrap = document.createElement('div');
      wrap.className = o.className || 'sf-lang-select-wrap';
      var label = document.createElement('label');
      label.className = 'sf-lang-select-label';
      var selectId = o.id || ('sf-lang-sel-' + Math.random().toString(36).slice(2, 7));
      label.setAttribute('for', selectId);
      label.textContent = o.label || SfI18n.t('language.label', null, 'Язык');

      var select = document.createElement('select');
      select.id = selectId;
      select.className = 'sf-lang-select';
      select.setAttribute('aria-label', label.textContent);

      wrap.appendChild(label);
      wrap.appendChild(select);
      el.appendChild(wrap);

      state.personalSelects.push(select);
      syncPersonalSelects();

      select.addEventListener('change', function () {
        var next = select.value;
        if (!next || next === state.locale) return;
        select.disabled = true;
        SfI18n.setUserLocale(next).catch(function () {
          select.value = state.locale;
          select.disabled = false;
        });
      });
      return select;
    },

    /** Монтирует `<select>` выбора валюты отображения в профиле кабинета. */
    mountCurrencySelect(container, opts) {
      var el = typeof container === 'string' ? document.getElementById(container) : container;
      if (!el) return null;
      var o = opts || {};
      el.setAttribute('data-no-translate', '');
      el.innerHTML = '';

      var wrap = document.createElement('div');
      wrap.className = o.className || 'sf-lang-select-wrap';
      var label = document.createElement('label');
      label.className = 'sf-lang-select-label';
      var selectId = o.id || 'sf-currency-pref-select';
      label.setAttribute('for', selectId);
      label.textContent = o.label || SfI18n.t('currency.profileTitle', null, 'Валюта отображения');

      var select = document.createElement('select');
      select.id = selectId;
      select.className = 'sf-lang-select';
      select.setAttribute('aria-label', label.textContent);

      var autoOpt = document.createElement('option');
      autoOpt.value = 'AUTO';
      autoOpt.textContent = SfI18n.t('currency.auto', null, 'Авто (по языку)');
      select.appendChild(autoOpt);

      CURRENCIES.forEach(function (code) {
        var opt = document.createElement('option');
        opt.value = code;
        opt.textContent = code + ' (' + currencySymbol(code) + ')';
        select.appendChild(opt);
      });
      select.value = o.current && CURRENCIES.indexOf(o.current) !== -1 ? o.current : 'AUTO';
      if (o.current && CURRENCIES.indexOf(o.current) !== -1) {
        state.currency = o.current;
      }

      var hint = document.createElement('p');
      hint.className = 'card-subtitle';
      hint.style.margin = '6px 0 0';
      hint.textContent = SfI18n.t('currency.profileSubtitle', null, 'Ориентировочный пересчёт тарифов и сводок по курсу ЦБ РФ. Суммы накладных для 1С не меняются.');

      wrap.appendChild(label);
      wrap.appendChild(select);
      el.appendChild(wrap);
      el.appendChild(hint);

      select.addEventListener('change', function () {
        var val = select.value;
        var hasKey = false;
        try { hasKey = Boolean(window.App && window.App.apiKey); } catch (e) { hasKey = false; }
        var p = hasKey
          ? window.App.apiJson('/profile/currency', { method: 'PATCH', body: { currency: val === 'AUTO' ? null : val } })
          : Promise.resolve();
        p.then(function () {
          if (val !== 'AUTO') {
            SfI18n.setCurrency(val);
          } else {
            state.currency = state.defaultCurrency;
            writeCookie(CURRENCY_COOKIE, '', -1);
            emitChange();
          }
          if (window.App && window.App.notify) {
            window.App.notify(SfI18n.t('currency.saved', null, 'Валюта отображения сохранена'), 'success');
          }
        }).catch(function () {
          if (window.App && window.App.notify) {
            window.App.notify(SfI18n.t('language.saveFailed', null, 'Не удалось сохранить'), 'error');
          }
        });
      });
      return select;
    },

    translateTree: translateTree,
  };

  window.SfI18n = SfI18n;

  if (window.SF_I18N_BOOT) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { SfI18n.init('public'); });
    } else {
      SfI18n.init('public');
    }
  }
})();
