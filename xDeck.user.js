// ==UserScript==
// @name         xDeck – multi-column X dashboard
// @namespace    https://github.com/abd3lraouf
// @version      0.2.0
// @description  TweetDeck-style multi-column dashboard for X: opening x.com shows the deck (Classic X is one click away). Columns are real x.com pages, so everything X can do works inside them. Built for wide and 4K screens: column widths, zoom, fit-to-screen, auto-refresh, drag to reorder. No security headers are removed.
// @author       abd3lraouf
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @homepageURL  https://github.com/abd3lraouf/xDeck
// @supportURL   https://github.com/abd3lraouf/xDeck/issues
// @updateURL    https://raw.githubusercontent.com/abd3lraouf/xDeck/main/xDeck.user.js
// @downloadURL  https://raw.githubusercontent.com/abd3lraouf/xDeck/main/xDeck.user.js
// ==/UserScript==

/*
 * How it works
 * - x.com sends `X-Frame-Options: SAMEORIGIN` and `frame-ancestors 'self'`,
 *   so an x.com page may frame other x.com pages. The deck page
 *   (x.com/i/xdeck) stops X's own app from loading and builds the deck;
 *   every column is an <iframe> of a normal x.com page.
 * - Column frames carry window.name "xdeck:<id>". In such a frame this
 *   script only adds a little CSS (hides X's bottom tab bar and logo row).
 * - Everything else (tab choice, zoom, refresh, back) is driven from the
 *   deck through same-origin DOM access.
 */
(function () {
    'use strict';

    var DECK_PATH = '/i/xdeck';
    var FRAME_PREFIX = 'xdeck:';
    var STORE_KEY = 'xdeck.state.v1';
    var CLASSIC_KEY = 'xdeck.classic';

    var isTop = typeof window !== 'undefined' && window.top === window.self;

    // ------------------------------------------------------------------ model
    var WIDTHS = { s: 340, m: 400, l: 480, xl: 600 };
    var REFRESH_STEPS = [0, 60, 120, 300, 900];

    var TYPES = {
        home:          { label: 'For you',       icon: 'home',     path: '/home', tab: 0 },
        following:     { label: 'Following',     icon: 'users',    path: '/home', tab: 1 },
        notifications: { label: 'Notifications', icon: 'bell',     path: '/notifications' },
        mentions:      { label: 'Mentions',      icon: 'at',       path: '/notifications/mentions' },
        search:        { label: 'Search',        icon: 'search',   input: 'query',  placeholder: 'Words, #tags, from:user …' },
        list:          { label: 'List',          icon: 'list',     input: 'list',   placeholder: 'List link or ID' },
        profile:       { label: 'Profile',       icon: 'user',     input: 'handle', placeholder: '@handle' },
        bookmarks:     { label: 'Bookmarks',     icon: 'bookmark', path: '/i/bookmarks' },
        explore:       { label: 'Explore',       icon: 'hash',     path: '/explore' },
        messages:      { label: 'Messages',      icon: 'mail',     path: '/messages' },
        grok:          { label: 'Grok',          icon: 'spark',    path: '/i/grok' },
        custom:        { label: 'Any X page',    icon: 'link',     input: 'url',    placeholder: 'x.com link or /path' }
    };
    var TYPE_ORDER = ['home', 'following', 'notifications', 'mentions', 'search', 'list',
        'profile', 'bookmarks', 'explore', 'messages', 'grok', 'custom'];

    /** Turns user input into a safe same-origin path, or null. */
    function columnPath(type, value) {
        var def = TYPES[type];
        if (!def) return null;
        if (!def.input) return def.path;
        var v = String(value == null ? '' : value).trim();
        if (!v) return null;
        if (def.input === 'query') return '/search?q=' + encodeURIComponent(v) + '&src=typed_query&f=live';
        if (def.input === 'handle') {
            var h = v.replace(/^@/, '').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').split(/[/?#]/)[0];
            return /^[A-Za-z0-9_]{1,15}$/.test(h) ? '/' + h : null;
        }
        if (def.input === 'list') {
            var m = v.match(/^(\d{1,25})$/) || v.match(/\/i\/lists\/(\d{1,25})(?:[/?#]|$)/);
            return m ? '/i/lists/' + m[1] : null;
        }
        if (def.input === 'url') {
            var u;
            try {
                u = new URL(/^\//.test(v) ? v : (/^https?:\/\//i.test(v) ? v : 'https://' + v), 'https://x.com');
            } catch (e) { return null; }
            if (!/^(www\.)?(x|twitter)\.com$/i.test(u.hostname) || !/^https?:$/.test(u.protocol)) return null;
            var p = u.pathname + u.search;
            if (p.replace(/\/+$/, '') === DECK_PATH || p.indexOf(DECK_PATH + '?') === 0) return null;
            return p;
        }
        return null;
    }

    /** Same page? Path must match; for search also the query text. */
    function samePlace(a, b) {
        if (!a || !b) return false;
        var ua, ub;
        try { ua = new URL(a, 'https://x.com'); ub = new URL(b, 'https://x.com'); } catch (e) { return false; }
        var pa = ua.pathname.replace(/\/+$/, '') || '/', pb = ub.pathname.replace(/\/+$/, '') || '/';
        if (pa.toLowerCase() !== pb.toLowerCase()) return false;
        if (pa === '/search') return (ua.searchParams.get('q') || '') === (ub.searchParams.get('q') || '');
        return true;
    }

    function columnTitle(type, value) {
        var def = TYPES[type];
        var v = String(value == null ? '' : value).trim();
        if (!def) return 'Column';
        if (def.input === 'query') return v;
        if (def.input === 'handle') return '@' + v.replace(/^@/, '').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').split(/[/?#]/)[0];
        if (def.input === 'list') return 'List';
        if (def.input === 'url') { var p = columnPath(type, v); return p ? p.split('?')[0] : v; }
        return def.label;
    }

    var idCounter = 0;
    function newId() { idCounter++; return Date.now().toString(36) + idCounter.toString(36); }

    function makeColumn(type, value) {
        var path = columnPath(type, value);
        if (!path) return null;
        return { id: newId(), type: type, value: TYPES[type].input ? String(value).trim() : '',
            title: columnTitle(type, value), path: path, width: 'm', refresh: 0 };
    }

    function defaultState() {
        return { version: 1, zoom: 0, fit: true, takeover: true, columns: ['home', 'following', 'notifications', 'bookmarks'].map(function (t) {
            return makeColumn(t, '');
        }) };
    }

    /** Validates stored state; anything odd falls back to safe values. */
    function normalizeState(raw) {
        var base = defaultState();
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.columns)) return base;
        var out = { version: 1, zoom: 0, fit: raw.fit !== false, takeover: raw.takeover !== false, columns: [] };
        var z = Number(raw.zoom);
        out.zoom = isFinite(z) && z >= 0.5 && z <= 3 ? Math.round(z * 100) / 100 : 0;
        var seen = {};
        raw.columns.forEach(function (c) {
            if (!c || !TYPES[c.type]) return;
            var path = columnPath(c.type, c.value);
            if (!path) return;
            var id = typeof c.id === 'string' && /^[a-z0-9]{1,32}$/.test(c.id) && !seen[c.id] ? c.id : newId();
            seen[id] = true;
            out.columns.push({ id: id, type: c.type, value: TYPES[c.type].input ? String(c.value).trim() : '',
                title: columnTitle(c.type, c.value), path: path,
                width: WIDTHS[c.width] ? c.width : 'm',
                refresh: REFRESH_STEPS.indexOf(Number(c.refresh)) >= 0 ? Number(c.refresh) : 0 });
        });
        return out;
    }

    /**
     * Does this top-level page show the deck? x.com/i/xdeck always; x.com and
     * x.com/home too, unless the setting is off or this tab chose Classic X.
     */
    function shouldOpenDeck(path, takeover, classic) {
        var p = String(path || '').replace(/\/+$/, '');
        if (p === DECK_PATH) return true;
        return (p === '' || p === '/home') && takeover !== false && !classic;
    }

    /** Zoom for the deck: stored value, or a guess from the screen size. */
    function autoZoom(innerWidth, dpr) {
        var physical = innerWidth * (dpr || 1);
        if (physical >= 3400 && (dpr || 1) < 1.4) return 1.5;
        if (physical >= 2500 && (dpr || 1) < 1.2) return 1.25;
        return 1;
    }

    // Export for tests (Node vm). Harmless in the browser.
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { columnPath: columnPath, samePlace: samePlace, shouldOpenDeck: shouldOpenDeck, columnTitle: columnTitle, makeColumn: makeColumn,
            normalizeState: normalizeState, defaultState: defaultState, autoZoom: autoZoom, TYPES: TYPES,
            WIDTHS: WIDTHS, REFRESH_STEPS: REFRESH_STEPS };
        return;
    }

    // ------------------------------------------------------------------ column frame
    function bootColumn() {
        var css = [
            'html { scrollbar-width: thin; scrollbar-color: rgba(113, 118, 123, .45) transparent; }',
            // X's mobile bottom tab bar and floating Post button (the deck has its own)
            'div.fixed.inset-x-0.bottom-0.z-30 { display: none !important; }',
            // Home header row with the account avatar, X logo and Subscribe
            'main header > div:has(> a[aria-label="X"]) { display: none !important; }',
            // X's own left icon bar (tablet layout) – the deck has a rail already
            'div.hidden:has(> div nav[aria-label="Primary"]), div.hidden:has(> div > div > nav) { display: none !important; }',
            // let the timeline use the whole column instead of X's 600 px
            ':has(main), main { --x-main-column-width: 100% !important; }'
        ];
        if (window.name === FRAME_PREFIX + 'compose') {
            css = css.concat([
                'html, body { background: transparent !important; }',
                'body > div.mx-auto { visibility: hidden !important; }',
                '[role="presentation"].fixed.inset-0 { background: transparent !important; }'
            ]);
        }
        css = css.join('\n');
        var add = function () {
            if (!document.documentElement) return false;
            var s = document.createElement('style');
            s.id = 'xdeck-column-style';
            s.textContent = css;
            document.documentElement.appendChild(s);
            return true;
        };
        if (!add()) document.addEventListener('readystatechange', function once() {
            if (add()) document.removeEventListener('readystatechange', once);
        });
    }

    // ------------------------------------------------------------------ deck
    function bootDeck() {
        try { window.stop(); } catch (e) { /* ignore */ }
        var build = function () {
            var html = document.documentElement;
            if (!html) { html = document.createElement('html'); document.appendChild(html); }
            while (html.firstChild) html.removeChild(html.firstChild);
            for (var i = html.attributes.length - 1; i >= 0; i--) html.removeAttribute(html.attributes[i].name);
            html.setAttribute('lang', 'en');
            var head = document.createElement('head');
            var meta = document.createElement('meta');
            meta.setAttribute('charset', 'utf-8');
            head.appendChild(meta);
            var title = document.createElement('title');
            title.textContent = 'xDeck';
            head.appendChild(title);
            var style = document.createElement('style');
            style.textContent = DECK_CSS;
            head.appendChild(style);
            html.appendChild(head);
            html.appendChild(document.createElement('body'));
            new Deck().start();
        };
        if (document.readyState === 'loading' && !document.documentElement) {
            document.addEventListener('readystatechange', build, { once: true });
        } else build();
    }

    // ------------------------------------------------------------------ icons
    var ICONS = {
        home: 'M3 10.5L12 3l9 7.5V21h-6v-6H9v6H3z',
        users: 'M16 20v-1.5a4 4 0 00-4-4H6a4 4 0 00-4 4V20M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM22 20v-1.5a4 4 0 00-3-3.85M16 4.15a3.5 3.5 0 010 6.7',
        bell: 'M18 8.5a6 6 0 10-12 0c0 7-3 8.5-3 8.5h18s-3-1.5-3-8.5M13.7 21a2 2 0 01-3.4 0',
        at: 'M16 12a4 4 0 11-8 0 4 4 0 018 0zM16 12v1.5a2.5 2.5 0 005 0V12a9 9 0 10-3.6 7.2',
        search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20.5 20.5l-4.3-4.3',
        list: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01',
        user: 'M20 21v-1.5a4 4 0 00-4-4H8a4 4 0 00-4 4V21M12 11.5a4 4 0 100-8 4 4 0 000 8z',
        bookmark: 'M18.5 21L12 16.5 5.5 21V5a2 2 0 012-2h9a2 2 0 012 2z',
        hash: 'M4.5 9h16M3.5 15h16M10.5 3l-2 18M15.5 3l-2 18',
        mail: 'M3.5 5.5h17v13h-17zM3.5 6.5l8.5 6.5 8.5-6.5',
        spark: 'M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9zM19 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
        link: 'M10 13.5a4.5 4.5 0 006.4.4l3-3a4.5 4.5 0 00-6.4-6.4l-1.5 1.5M14 10.5a4.5 4.5 0 00-6.4-.4l-3 3a4.5 4.5 0 006.4 6.4l1.5-1.5',
        plus: 'M12 5v14M5 12h14',
        back: 'M14.5 18l-6-6 6-6',
        top: 'M12 19V6M6 11.5l6-6 6 6',
        refresh: 'M20 12a8 8 0 11-2.6-5.9L20 8.5M20 3.5v5h-5',
        more: 'M6 12h.01M12 12h.01M18 12h.01',
        close: 'M17 7L7 17M7 7l10 10',
        sliders: 'M5 20v-6M5 10V4M12 20v-8M12 8V4M19 20v-4M19 12V4M2.5 14h5M9.5 8h5M16.5 16h5',
        pen: 'M4 20h4L19 9a2.8 2.8 0 00-4-4L4 16zM13.5 6.5l4 4',
        external: 'M14 4h6v6M20 4l-9 9M18 14v4.5a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 014 18.5v-11A1.5 1.5 0 015.5 6H10',
        grip: 'M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01',
        x: 'M4 4l16 16M20 4L4 20',
        trash: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10.5 11v5.5M13.5 11v5.5',
        fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'
    };
    var SVG_NS = 'http://www.w3.org/2000/svg';
    function icon(name, cls) {
        var svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('class', 'xd-ico' + (cls ? ' ' + cls : ''));
        var p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', ICONS[name] || ICONS.link);
        svg.appendChild(p);
        return svg;
    }
    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }
    function iconButton(name, label, cls) {
        var b = el('button', 'xd-ibtn' + (cls ? ' ' + cls : ''));
        b.type = 'button';
        b.title = label;
        b.setAttribute('aria-label', label);
        b.appendChild(icon(name));
        return b;
    }
    function reducedMotion() {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }

    // ------------------------------------------------------------------ Deck
    function Deck() {
        var stored = null;
        try { stored = JSON.parse(GM_getValue(STORE_KEY, 'null')); } catch (e) { stored = null; }
        this.state = normalizeState(stored);
        this.cols = {};          // id -> runtime { col, root, frame, ... }
        this.loadQueue = [];
        this.panel = null;
    }

    Deck.prototype.save = function () {
        try { GM_setValue(STORE_KEY, JSON.stringify(this.state)); } catch (e) { /* ignore */ }
    };

    Deck.prototype.zoom = function () {
        return this.state.zoom || autoZoom(window.innerWidth, window.devicePixelRatio);
    };

    Deck.prototype.start = function () {
        var self = this;
        var body = document.body;
        this.app = el('div', 'xd-app');
        this.rail = this.buildRail();
        this.strip = el('div', 'xd-strip');
        this.empty = this.buildEmpty();
        this.app.appendChild(this.rail);
        this.app.appendChild(this.strip);
        this.app.appendChild(this.empty);
        body.appendChild(this.app);
        this.applyZoom();
        this.state.columns.forEach(function (c) { self.mountColumn(c, false); });
        this.updateEmpty();
        this.pumpLoads();
        document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') { self.closePanel(); self.closeMenus(); self.closeCompose(); }
        });
        document.addEventListener('click', function (ev) {
            if (!ev.target.closest || !ev.target.closest('.xd-menu, .xd-more')) self.closeMenus();
        });
        window.addEventListener('resize', function () { if (!self.state.zoom) self.applyZoom(); });
        setInterval(function () { self.tick(); }, 1000);
    };

    Deck.prototype.applyZoom = function () {
        var z = this.zoom();
        document.documentElement.style.setProperty('--xd-zoom', String(z));
        this.app.style.zoom = String(z);
        this.app.classList.toggle('is-fit', !!this.state.fit);
        for (var id in this.cols) this.sizeColumn(this.cols[id]);
    };

    Deck.prototype.buildRail = function () {
        var self = this;
        var rail = el('nav', 'xd-rail');
        var brand = el('div', 'xd-brand');
        brand.appendChild(icon('x', 'xd-brand-x'));
        brand.title = 'xDeck';
        rail.appendChild(brand);
        var compose = iconButton('pen', 'New post', 'xd-rail-primary');
        compose.addEventListener('click', function () { self.openCompose(); });
        rail.appendChild(compose);
        var add = iconButton('plus', 'Add column');
        add.addEventListener('click', function () { self.togglePanel('add'); });
        rail.appendChild(add);
        var refresh = iconButton('refresh', 'Refresh all columns');
        refresh.addEventListener('click', function () {
            for (var id in self.cols) self.refreshColumn(self.cols[id], true);
        });
        rail.appendChild(refresh);
        this.navList = el('div', 'xd-rail-cols');
        rail.appendChild(this.navList);
        var spacer = el('div', 'xd-rail-space');
        rail.appendChild(spacer);
        var settings = iconButton('sliders', 'Deck settings');
        settings.addEventListener('click', function () { self.togglePanel('settings'); });
        rail.appendChild(settings);
        var exit = iconButton('external', 'Classic X (this tab)');
        exit.addEventListener('click', function () {
            try { sessionStorage.setItem(CLASSIC_KEY, '1'); } catch (e) { /* ignore */ }
            location.assign('/home');
        });
        rail.appendChild(exit);
        return rail;
    };

    Deck.prototype.buildEmpty = function () {
        var self = this;
        var box = el('div', 'xd-empty');
        box.appendChild(el('div', 'xd-empty-title', 'Your deck is empty'));
        box.appendChild(el('div', 'xd-empty-sub', 'Add timelines, searches, lists or profiles side by side.'));
        var b = el('button', 'xd-cta', 'Add column');
        b.type = 'button';
        b.addEventListener('click', function () { self.togglePanel('add'); });
        box.appendChild(b);
        return box;
    };

    Deck.prototype.updateEmpty = function () {
        this.empty.classList.toggle('is-visible', this.state.columns.length === 0);
        this.renderNav();
    };

    Deck.prototype.renderNav = function () {
        var self = this;
        while (this.navList.firstChild) this.navList.removeChild(this.navList.firstChild);
        this.state.columns.forEach(function (c, i) {
            var b = iconButton(TYPES[c.type].icon, (i + 1) + '. ' + c.title, 'xd-rail-col');
            b.addEventListener('click', function () { self.revealColumn(c.id, true); });
            self.navList.appendChild(b);
        });
    };

    // ---------------------------------------------------------------- columns
    Deck.prototype.mountColumn = function (col, animate) {
        var self = this;
        var rt = { col: col, base: col.path, stack: [col.path], lastPath: col.path, loadedAt: 0, lastRefresh: Date.now(),
            hover: false, tabDone: false, loaded: false, tabClickAt: 0 };
        var root = el('section', 'xd-col' + (animate && !reducedMotion() ? ' is-entering' : ''));
        root.setAttribute('data-id', col.id);
        var head = el('header', 'xd-col-head');
        head.draggable = true;
        var grip = el('span', 'xd-grip');
        grip.appendChild(icon('grip'));
        head.appendChild(grip);
        var badge = el('span', 'xd-col-icon xd-t-' + col.type);
        badge.appendChild(icon(TYPES[col.type].icon));
        head.appendChild(badge);
        var titles = el('div', 'xd-col-titles');
        rt.titleEl = el('div', 'xd-col-title', col.title);
        rt.subEl = el('div', 'xd-col-sub', TYPES[col.type].input ? TYPES[col.type].label : '');
        titles.appendChild(rt.titleEl);
        titles.appendChild(rt.subEl);
        head.appendChild(titles);
        rt.backBtn = iconButton('back', 'Back', 'xd-back');
        rt.backBtn.addEventListener('click', function () { self.goBack(rt); });
        head.insertBefore(rt.backBtn, grip.nextSibling);
        var acts = el('div', 'xd-col-acts');
        var topB = iconButton('top', 'Scroll to top');
        topB.addEventListener('click', function () { self.scrollTop(rt); });
        var refB = iconButton('refresh', 'Refresh');
        refB.addEventListener('click', function () { self.refreshColumn(rt, true); });
        var more = iconButton('more', 'Column options', 'xd-more');
        more.addEventListener('click', function (ev) { ev.stopPropagation(); self.toggleMenu(rt, more); });
        acts.appendChild(topB);
        acts.appendChild(refB);
        acts.appendChild(more);
        head.appendChild(acts);
        rt.refreshDot = el('span', 'xd-live');
        rt.refreshDot.title = 'Auto-refresh on';
        badge.appendChild(rt.refreshDot);
        root.appendChild(head);

        var body = el('div', 'xd-col-body');
        var frame = document.createElement('iframe');
        frame.name = FRAME_PREFIX + col.id;
        frame.setAttribute('title', col.title);
        frame.setAttribute('allow', 'autoplay; fullscreen; clipboard-write');
        frame.className = 'xd-frame';
        body.appendChild(frame);
        var skel = el('div', 'xd-skel');
        for (var i = 0; i < 4; i++) {
            var row = el('div', 'xd-skel-row');
            row.appendChild(el('span', 'xd-skel-av'));
            var lines = el('span', 'xd-skel-lines');
            lines.appendChild(el('span', 'xd-skel-l1'));
            lines.appendChild(el('span', 'xd-skel-l2'));
            lines.appendChild(el('span', 'xd-skel-l3'));
            row.appendChild(lines);
            skel.appendChild(row);
        }
        body.appendChild(skel);
        root.appendChild(body);
        frame.addEventListener('load', function () { self.onFrameLoad(rt); });
        root.addEventListener('mouseenter', function () { rt.hover = true; });
        root.addEventListener('mouseleave', function () { rt.hover = false; });
        this.bindDrag(rt, head, root);
        rt.root = root;
        rt.frame = frame;
        this.cols[col.id] = rt;
        this.strip.appendChild(root);
        this.sizeColumn(rt);
        this.applyOrder();
        this.updateLive(rt);
        this.loadQueue.push(rt);
        if (animate) setTimeout(function () { root.classList.remove('is-entering'); }, 30);
        return rt;
    };

    Deck.prototype.sizeColumn = function (rt) {
        var w = WIDTHS[rt.col.width] || WIDTHS.m;
        rt.root.style.setProperty('--xd-w', w + 'px');
    };

    Deck.prototype.applyOrder = function () {
        var self = this;
        this.state.columns.forEach(function (c, i) {
            var rt = self.cols[c.id];
            if (rt) rt.root.style.order = String(i);
        });
    };

    /** Loads frames one after another so X is not hit with N app starts at once. */
    Deck.prototype.pumpLoads = function () {
        var self = this;
        if (this.pumping) return;
        this.pumping = true;
        var next = function () {
            var rt = self.loadQueue.shift();
            if (!rt) { self.pumping = false; return; }
            if (self.cols[rt.col.id] === rt) rt.frame.src = rt.col.path;
            setTimeout(next, 650);
        };
        next();
    };

    Deck.prototype.frameDoc = function (rt) {
        try { return rt.frame.contentDocument; } catch (e) { return null; }
    };
    Deck.prototype.frameWin = function (rt) {
        try { return rt.frame.contentWindow; } catch (e) { return null; }
    };

    Deck.prototype.onFrameLoad = function (rt) {
        if (!rt.frame.getAttribute('src')) return;
        rt.loaded = true;
        rt.loadedAt = Date.now();
        rt.settling = true;
        rt.tabDone = false;
        rt.root.classList.add('is-loaded');
        this.selectTab(rt);
    };

    /** For You / Following share the /home URL: pick the right tab. */
    Deck.prototype.selectTab = function (rt) {
        var self = this;
        var want = TYPES[rt.col.type].tab;
        if (want == null) { rt.tabDone = true; return; }
        var tries = 0;
        var attempt = function () {
            if (self.cols[rt.col.id] !== rt) return;
            var doc = self.frameDoc(rt);
            var win = self.frameWin(rt);
            if (!doc || !win || win.location.pathname !== '/home') { rt.tabDone = true; return; }
            var tabs = doc.querySelectorAll('main [role="tablist"] [role="tab"]');
            if (tabs.length > want) {
                if (tabs[want].getAttribute('aria-selected') !== 'true') tabs[want].click();
                rt.tabDone = true;
                return;
            }
            if (++tries < 60) setTimeout(attempt, 250);
        };
        attempt();
    };

    /** X shares the chosen Home tab between frames: keep each column on its own tab. */
    Deck.prototype.keepTab = function (rt, now) {
        var want = TYPES[rt.col.type].tab;
        if (want == null || rt.root.classList.contains('is-away') || now - rt.tabClickAt < 2500) return;
        var doc = this.frameDoc(rt);
        if (!doc) return;
        var tabs = doc.querySelectorAll('main [role="tablist"] [role="tab"]');
        if (tabs.length > want && tabs[want].getAttribute('aria-selected') !== 'true') {
            rt.tabClickAt = now;
            tabs[want].click();
        }
    };

    Deck.prototype.currentPath = function (rt) {
        var win = this.frameWin(rt);
        try { return win ? win.location.pathname + win.location.search : null; } catch (e) { return null; }
    };

    Deck.prototype.tick = function () {
        var now = Date.now();
        for (var id in this.cols) {
            var rt = this.cols[id];
            if (!rt.loaded) continue;
            var p = this.currentPath(rt);
            if (p && p !== rt.lastPath) this.onNavigate(rt, p);
            if (rt.settling && now - rt.loadedAt >= 6000) rt.settling = false;
            this.keepTab(rt, now);
            if (rt.col.refresh && now - rt.lastRefresh >= rt.col.refresh * 1000) {
                rt.lastRefresh = now;
                this.refreshColumn(rt, false);
            }
        }
    };

    Deck.prototype.onNavigate = function (rt, p) {
        var st = rt.stack;
        // A redirect right after load (X moved the page) becomes the column's start page.
        if (rt.settling && st.length === 1 && Date.now() - rt.loadedAt < 6000) {
            rt.base = p;
            st[0] = p;
            rt.lastPath = p;
            rt.root.classList.remove('is-away');
            return;
        }
        rt.settling = false;
        if (samePlace(st[st.length - 1], p)) st[st.length - 1] = p;
        else if (st.length > 1 && samePlace(st[st.length - 2], p)) st.pop();
        else st.push(p);
        if (st.length > 50) st.splice(1, st.length - 50);
        rt.lastPath = p;
        var atBase = samePlace(p, rt.base);
        rt.root.classList.toggle('is-away', !atBase);
        var doc = this.frameDoc(rt);
        var t = doc && doc.title ? doc.title.replace(/\s*\/\s*X\s*$/, '').replace(/^\(\d+\)\s*/, '') : '';
        rt.subEl.textContent = atBase ? (TYPES[rt.col.type].input ? TYPES[rt.col.type].label : '') : (t || p);
        if (rt.col.type === 'home' || rt.col.type === 'following') {
            if (atBase && !rt.tabDone) this.selectTab(rt);
        }
    };

    Deck.prototype.goBack = function (rt) {
        var win = this.frameWin(rt);
        if (!win) return;
        if (rt.stack.length > 1) { win.history.back(); return; }
        rt.stack = [rt.base];
        rt.frame.src = rt.base;
    };

    Deck.prototype.scrollTop = function (rt) {
        var win = this.frameWin(rt);
        if (win) win.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
    };

    /** Clicks X's "Show new posts" pill if there is one, else reloads when idle at the top. */
    Deck.prototype.refreshColumn = function (rt, manual) {
        var win = this.frameWin(rt);
        var doc = this.frameDoc(rt);
        if (!win || !doc || !rt.loaded) return;
        var away = rt.root.classList.contains('is-away');
        if (!manual) {
            if (away || rt.hover || document.hidden) return;
            if ((win.scrollY || 0) > 120) return;
            var active = doc.activeElement;
            if (active && /^(INPUT|TEXTAREA)$/.test(active.tagName) || (active && active.isContentEditable)) return;
        }
        var spin = rt.root.querySelector('.xd-col-acts .xd-ibtn:nth-child(2)');
        if (spin) { spin.classList.remove('is-spinning'); void spin.offsetWidth; spin.classList.add('is-spinning'); }
        var pill = null;
        var cands = doc.querySelectorAll('main button, main [role="button"]');
        for (var i = 0; i < cands.length && !pill; i++) {
            var tx = (cands[i].textContent || '').trim();
            if (tx.length < 40 && /^(show|see)\b.*\bposts?\b|\bnew posts?\b/i.test(tx)) pill = cands[i];
        }
        if (pill) { pill.click(); this.scrollTop(rt); return; }
        if (manual && away) { rt.frame.src = rt.base; rt.stack = [rt.base]; return; }
        rt.root.classList.remove('is-loaded');
        try { win.location.reload(); } catch (e) { rt.frame.src = rt.col.path; }
    };

    Deck.prototype.revealColumn = function (id, flash) {
        var rt = this.cols[id];
        if (!rt) return;
        rt.root.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', inline: 'nearest', block: 'nearest' });
        if (flash) {
            rt.root.classList.remove('is-flash');
            void rt.root.offsetWidth;
            rt.root.classList.add('is-flash');
        }
    };

    Deck.prototype.addColumn = function (type, value) {
        var col = makeColumn(type, value);
        if (!col) return false;
        this.state.columns.push(col);
        this.save();
        this.mountColumn(col, true);
        this.updateEmpty();
        this.pumpLoads();
        var self = this;
        setTimeout(function () { self.revealColumn(col.id, true); }, 60);
        return true;
    };

    Deck.prototype.removeColumn = function (rt) {
        var self = this;
        this.state.columns = this.state.columns.filter(function (c) { return c.id !== rt.col.id; });
        delete this.cols[rt.col.id];
        this.save();
        this.updateEmpty();
        var done = function () { if (rt.root.parentNode) rt.root.remove(); };
        if (reducedMotion()) { done(); return; }
        rt.root.classList.add('is-leaving');
        setTimeout(done, 380);
        rt.frame.src = 'about:blank';
        self.applyOrder();
    };

    Deck.prototype.updateLive = function (rt) {
        rt.root.classList.toggle('is-live', !!rt.col.refresh);
    };

    // ---------------------------------------------------------------- drag to reorder
    Deck.prototype.bindDrag = function (rt, head, root) {
        var self = this;
        head.addEventListener('dragstart', function (ev) {
            if (ev.target.closest && ev.target.closest('button')) { ev.preventDefault(); return; }
            self.dragId = rt.col.id;
            ev.dataTransfer.effectAllowed = 'move';
            try { ev.dataTransfer.setData('text/plain', rt.col.title); } catch (e) { /* ignore */ }
            root.classList.add('is-dragging');
            self.app.classList.add('is-dragging');
        });
        head.addEventListener('dragend', function () {
            root.classList.remove('is-dragging');
            self.app.classList.remove('is-dragging');
            self.dragId = null;
            var all = self.strip.querySelectorAll('.is-drop-before, .is-drop-after');
            for (var i = 0; i < all.length; i++) all[i].classList.remove('is-drop-before', 'is-drop-after');
        });
        root.addEventListener('dragover', function (ev) {
            if (!self.dragId || self.dragId === rt.col.id) return;
            ev.preventDefault();
            var r = root.getBoundingClientRect();
            var after = ev.clientX > r.left + r.width / 2;
            root.classList.toggle('is-drop-after', after);
            root.classList.toggle('is-drop-before', !after);
        });
        root.addEventListener('dragleave', function () { root.classList.remove('is-drop-before', 'is-drop-after'); });
        root.addEventListener('drop', function (ev) {
            if (!self.dragId || self.dragId === rt.col.id) return;
            ev.preventDefault();
            var after = root.classList.contains('is-drop-after');
            root.classList.remove('is-drop-before', 'is-drop-after');
            var cols = self.state.columns;
            var from = cols.findIndex(function (c) { return c.id === self.dragId; });
            var moved = cols.splice(from, 1)[0];
            var to = cols.findIndex(function (c) { return c.id === rt.col.id; }) + (after ? 1 : 0);
            cols.splice(to, 0, moved);
            self.save();
            // CSS order only: moving an iframe in the DOM would reload it.
            self.applyOrder();
            self.renderNav();
            self.revealColumn(moved.id, true);
        });
    };

    // ---------------------------------------------------------------- column menu
    Deck.prototype.closeMenus = function () {
        var open = document.querySelectorAll('.xd-menu');
        for (var i = 0; i < open.length; i++) open[i].remove();
        var on = document.querySelectorAll('.xd-more.is-on');
        for (var j = 0; j < on.length; j++) on[j].classList.remove('is-on');
    };

    Deck.prototype.toggleMenu = function (rt, anchor) {
        var self = this;
        var wasOpen = anchor.classList.contains('is-on');
        this.closeMenus();
        if (wasOpen) return;
        anchor.classList.add('is-on');
        var m = el('div', 'xd-menu');
        m.addEventListener('click', function (ev) { ev.stopPropagation(); });
        m.appendChild(el('div', 'xd-menu-label', 'Width'));
        m.appendChild(this.segmented(['s', 'm', 'l', 'xl'], ['S', 'M', 'L', 'XL'], rt.col.width, function (v) {
            rt.col.width = v; self.save(); self.sizeColumn(rt);
        }));
        m.appendChild(el('div', 'xd-menu-label', 'Auto-refresh'));
        m.appendChild(this.segmented(REFRESH_STEPS, ['Off', '1m', '2m', '5m', '15m'], rt.col.refresh, function (v) {
            rt.col.refresh = v; rt.lastRefresh = Date.now(); self.save(); self.updateLive(rt);
        }));
        var row = el('div', 'xd-menu-row');
        var open = el('a', 'xd-menu-btn');
        open.href = rt.lastPath || rt.col.path;
        open.target = '_blank';
        open.rel = 'noopener';
        open.appendChild(icon('external'));
        open.appendChild(el('span', '', 'Open in tab'));
        row.appendChild(open);
        var rm = el('button', 'xd-menu-btn is-danger');
        rm.type = 'button';
        rm.appendChild(icon('trash'));
        rm.appendChild(el('span', '', 'Remove'));
        rm.addEventListener('click', function () { self.closeMenus(); self.removeColumn(rt); });
        row.appendChild(rm);
        m.appendChild(row);
        rt.root.querySelector('.xd-col-head').appendChild(m);
    };

    Deck.prototype.segmented = function (values, labels, current, onPick) {
        var wrap = el('div', 'xd-seg');
        values.forEach(function (v, i) {
            var b = el('button', 'xd-seg-btn' + (v === current ? ' is-on' : ''), labels[i]);
            b.type = 'button';
            b.addEventListener('click', function () {
                var all = wrap.querySelectorAll('.xd-seg-btn');
                for (var k = 0; k < all.length; k++) all[k].classList.remove('is-on');
                b.classList.add('is-on');
                onPick(v);
            });
            wrap.appendChild(b);
        });
        return wrap;
    };

    // ---------------------------------------------------------------- side panels
    Deck.prototype.closePanel = function () {
        if (!this.panel) return;
        var p = this.panel;
        this.panel = null;
        this.panelKind = null;
        p.classList.remove('is-open');
        setTimeout(function () { p.remove(); }, 260);
    };

    Deck.prototype.togglePanel = function (kind) {
        if (this.panelKind === kind) { this.closePanel(); return; }
        this.closePanel();
        var p = kind === 'add' ? this.buildAddPanel() : this.buildSettingsPanel();
        this.app.appendChild(p);
        this.panel = p;
        this.panelKind = kind;
        void p.offsetWidth;
        p.classList.add('is-open');
        var first = p.querySelector('button, input');
        if (first) first.focus({ preventScroll: true });
    };

    Deck.prototype.panelShell = function (title) {
        var self = this;
        var p = el('aside', 'xd-panel');
        var h = el('div', 'xd-panel-head');
        h.appendChild(el('div', 'xd-panel-title', title));
        var c = iconButton('close', 'Close');
        c.addEventListener('click', function () { self.closePanel(); });
        h.appendChild(c);
        p.appendChild(h);
        return p;
    };

    Deck.prototype.buildAddPanel = function () {
        var self = this;
        var p = this.panelShell('Add column');
        var grid = el('div', 'xd-types');
        var form = el('form', 'xd-form');
        var input = el('input', 'xd-input');
        input.type = 'text';
        input.autocomplete = 'off';
        input.spellcheck = false;
        var hint = el('div', 'xd-hint');
        var go = el('button', 'xd-cta', 'Add');
        go.type = 'submit';
        form.appendChild(input);
        form.appendChild(go);
        form.appendChild(hint);
        var picked = null;
        TYPE_ORDER.forEach(function (t) {
            var def = TYPES[t];
            var b = el('button', 'xd-type xd-t-' + t);
            b.type = 'button';
            var ic = el('span', 'xd-type-icon');
            ic.appendChild(icon(def.icon));
            b.appendChild(ic);
            b.appendChild(el('span', 'xd-type-label', def.label));
            b.addEventListener('click', function () {
                if (!def.input) {
                    self.addColumn(t, '');
                    b.classList.remove('is-added'); void b.offsetWidth; b.classList.add('is-added');
                    return;
                }
                picked = t;
                var all = grid.querySelectorAll('.xd-type');
                for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-picked', all[i] === b);
                input.placeholder = def.placeholder;
                input.value = '';
                hint.textContent = '';
                form.classList.add('is-open');
                input.focus();
            });
            grid.appendChild(b);
        });
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            if (!picked) return;
            if (self.addColumn(picked, input.value)) {
                input.value = '';
                hint.textContent = '';
                form.classList.remove('is-open');
                var all = grid.querySelectorAll('.xd-type');
                for (var i = 0; i < all.length; i++) all[i].classList.remove('is-picked');
                picked = null;
            } else {
                hint.textContent = 'That does not look right – check it and try again.';
                form.classList.remove('is-shake'); void form.offsetWidth; form.classList.add('is-shake');
            }
        });
        p.appendChild(grid);
        p.appendChild(form);
        p.appendChild(el('div', 'xd-panel-note', 'Tip: drag a column by its header to move it.'));
        return p;
    };

    Deck.prototype.buildSettingsPanel = function () {
        var self = this;
        var p = this.panelShell('Deck settings');
        var zrow = el('div', 'xd-set');
        var zl = el('div', 'xd-set-label', 'Zoom');
        var zv = el('div', 'xd-set-value');
        var range = el('input', 'xd-range');
        range.type = 'range';
        range.min = '75'; range.max = '200'; range.step = '5';
        var showZ = function () { zv.textContent = Math.round(self.zoom() * 100) + '%' + (self.state.zoom ? '' : ' (auto)'); };
        range.value = String(Math.round(this.zoom() * 100));
        range.addEventListener('input', function () {
            self.state.zoom = Number(range.value) / 100;
            self.applyZoom(); showZ();
        });
        range.addEventListener('change', function () { self.save(); });
        var auto = el('button', 'xd-link', 'Auto');
        auto.type = 'button';
        auto.addEventListener('click', function () {
            self.state.zoom = 0; self.save(); self.applyZoom();
            range.value = String(Math.round(self.zoom() * 100)); showZ();
        });
        var zhead = el('div', 'xd-set-head');
        zhead.appendChild(zl); zhead.appendChild(zv); zhead.appendChild(auto);
        zrow.appendChild(zhead);
        zrow.appendChild(range);
        zrow.appendChild(el('div', 'xd-set-note', 'Auto picks 150% on a 4K screen at 100% Windows scaling.'));
        showZ();
        p.appendChild(zrow);

        var frow = el('label', 'xd-set xd-switch-row');
        var ft = el('div', '');
        ft.appendChild(el('div', 'xd-set-label', 'Fill the screen'));
        ft.appendChild(el('div', 'xd-set-note', 'Columns stretch to use the whole width.'));
        var sw = el('input', 'xd-switch');
        sw.type = 'checkbox';
        sw.checked = !!this.state.fit;
        sw.addEventListener('change', function () { self.state.fit = sw.checked; self.save(); self.applyZoom(); });
        frow.appendChild(ft);
        frow.appendChild(sw);
        p.appendChild(frow);

        var trow = el('label', 'xd-set xd-switch-row');
        var tt = el('div', '');
        tt.appendChild(el('div', 'xd-set-label', 'Open the deck on x.com'));
        tt.appendChild(el('div', 'xd-set-note', 'x.com and x.com/home show the deck. Off: only x.com/i/xdeck does.'));
        var tsw = el('input', 'xd-switch');
        tsw.type = 'checkbox';
        tsw.checked = this.state.takeover !== false;
        tsw.addEventListener('change', function () { self.state.takeover = tsw.checked; self.save(); });
        trow.appendChild(tt);
        trow.appendChild(tsw);
        p.appendChild(trow);

        var allw = el('div', 'xd-set');
        allw.appendChild(el('div', 'xd-set-label', 'Width of every column'));
        allw.appendChild(this.segmented(['s', 'm', 'l', 'xl'], ['S', 'M', 'L', 'XL'], null, function (v) {
            self.state.columns.forEach(function (c) { c.width = v; if (self.cols[c.id]) self.sizeColumn(self.cols[c.id]); });
            self.save();
        }));
        p.appendChild(allw);

        var reset = el('button', 'xd-menu-btn is-danger xd-reset');
        reset.type = 'button';
        reset.appendChild(icon('refresh'));
        var resetLabel = el('span', '', 'Reset to the default columns');
        reset.appendChild(resetLabel);
        var armed = false;
        reset.addEventListener('click', function () {
            if (!armed) { armed = true; resetLabel.textContent = 'Click again to reset'; reset.classList.add('is-armed');
                setTimeout(function () { armed = false; resetLabel.textContent = 'Reset to the default columns'; reset.classList.remove('is-armed'); }, 3000);
                return; }
            for (var id in self.cols) { self.cols[id].root.remove(); }
            self.cols = {};
            self.state = defaultState();
            self.save();
            self.state.columns.forEach(function (c) { self.mountColumn(c, true); });
            self.updateEmpty();
            self.applyZoom();
            self.pumpLoads();
            self.closePanel();
        });
        p.appendChild(reset);
        return p;
    };

    // ---------------------------------------------------------------- compose overlay
    Deck.prototype.openCompose = function () {
        var self = this;
        if (this.compose) return;
        var shade = el('div', 'xd-shade');
        var card = el('div', 'xd-compose');
        var frame = document.createElement('iframe');
        frame.name = FRAME_PREFIX + 'compose';
        frame.className = 'xd-frame';
        frame.setAttribute('allowtransparency', 'true');
        frame.src = '/compose/post';
        card.appendChild(frame);
        frame.addEventListener('load', function () {
            var doc = null;
            try { doc = frame.contentDocument; } catch (e) { doc = null; }
            if (!doc) return;
            doc.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !doc.querySelector('[role="menu"], [role="listbox"]')) self.closeCompose(); });
            doc.addEventListener('mousedown', function (ev) {
                var t = ev.target;
                if (!t || !t.closest) return;
                if (t.closest('[role="dialog"], [role="menu"], [role="listbox"], [role="alertdialog"], [data-testid="sheetDialog"]')) return;
                if (doc.querySelector('[role="dialog"]')) self.closeCompose();
            });
        });
        shade.appendChild(card);
        this.app.appendChild(shade);
        this.compose = { shade: shade, frame: frame, seen: false };
        void shade.offsetWidth;
        shade.classList.add('is-open');
        shade.addEventListener('click', function (ev) { if (ev.target === shade) self.closeCompose(); });
        // After posting, X leaves /compose: close the card then.
        this.compose.timer = setInterval(function () {
            var p = null;
            try { p = frame.contentWindow.location.pathname; } catch (e) { p = null; }
            if (p && /^\/compose\//.test(p)) self.compose.seen = true;
            else if (p && self.compose.seen && p !== 'blank') self.closeCompose();
        }, 300);
    };

    Deck.prototype.closeCompose = function () {
        var c = this.compose;
        if (!c) return;
        this.compose = null;
        clearInterval(c.timer);
        c.shade.classList.remove('is-open');
        setTimeout(function () { c.shade.remove(); }, 260);
    };

    // ------------------------------------------------------------------ styles
    var DECK_CSS = [
        ':root { color-scheme: dark; --xd-bg: #000; --xd-surface: #0b0d0f; --xd-raise: #16181c; --xd-line: #2f3336;',
        '  --xd-text: #e7e9ea; --xd-muted: #71767b; --xd-blue: #1d9bf0; --xd-violet: #7856ff; --xd-red: #f4212e;',
        '  --xd-green: #00ba7c; --xd-grad: linear-gradient(135deg, #1d9bf0, #7856ff); }',
        'html, body { margin: 0; height: 100%; background: var(--xd-bg); color: var(--xd-text); overflow: hidden;',
        '  font: 15px/1.35 TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif; }',
        '* { box-sizing: border-box; }',
        'button { font: inherit; color: inherit; }',
        '.xd-ico { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; flex: none; }',
        '.xd-app { position: fixed; inset: 0; display: flex; height: calc(100vh / var(--xd-zoom, 1)); width: calc(100vw / var(--xd-zoom, 1)); }',
        // rail
        '.xd-rail { flex: none; width: 60px; display: flex; flex-direction: column; align-items: center; gap: 6px;',
        '  padding: 12px 0; border-right: 1px solid var(--xd-line); background: var(--xd-bg); z-index: 3; }',
        '.xd-brand { width: 40px; height: 40px; display: grid; place-items: center; margin-bottom: 6px; border-radius: 12px;',
        '  background: var(--xd-grad); box-shadow: 0 6px 18px rgba(120, 86, 255, .35); }',
        '.xd-brand-x { width: 18px; height: 18px; stroke: #fff; stroke-width: 2.6; }',
        '.xd-ibtn { position: relative; width: 38px; height: 38px; display: grid; place-items: center; border: 0; border-radius: 9999px;',
        '  background: transparent; color: var(--xd-text); cursor: pointer; text-decoration: none;',
        '  transition: background-color .15s ease, color .15s ease, transform .15s ease; }',
        '.xd-ibtn:hover { background: rgba(231, 233, 234, .1); }',
        '.xd-ibtn:active { transform: scale(.92); }',
        '.xd-ibtn:focus-visible, .xd-cta:focus-visible, .xd-type:focus-visible, .xd-seg-btn:focus-visible { outline: 2px solid var(--xd-blue); outline-offset: 2px; }',
        '.xd-rail-primary { background: var(--xd-grad); color: #fff; box-shadow: 0 4px 14px rgba(29, 155, 240, .35); }',
        '.xd-rail-primary:hover { background: var(--xd-grad); filter: brightness(1.12); }',
        '.xd-rail-cols { display: flex; flex-direction: column; gap: 2px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--xd-line);',
        '  overflow-y: auto; scrollbar-width: none; }',
        '.xd-rail-col { color: var(--xd-muted); }',
        '.xd-rail-col:hover { color: var(--xd-text); }',
        '.xd-rail-col .xd-ico { width: 18px; height: 18px; }',
        '.xd-rail-space { flex: 1; }',
        // strip & columns
        '.xd-strip { flex: 1; min-width: 0; display: flex; overflow-x: auto; overflow-y: hidden; scroll-behavior: smooth;',
        '  scrollbar-width: thin; scrollbar-color: rgba(113, 118, 123, .5) transparent; }',
        '.xd-col { position: relative; flex: 0 0 var(--xd-w, 400px); width: var(--xd-w, 400px); display: flex; flex-direction: column;',
        '  border-right: 1px solid var(--xd-line); background: var(--xd-bg); min-height: 0;',
        '  transition: flex-basis .3s cubic-bezier(.2, .8, .2, 1), width .3s cubic-bezier(.2, .8, .2, 1), opacity .3s ease, transform .35s cubic-bezier(.2, .8, .2, 1); }',
        '.xd-app.is-fit .xd-col { flex: 1 0 var(--xd-w, 400px); }',
        '.xd-col.is-entering { opacity: 0; transform: translateY(18px) scale(.98); }',
        '.xd-col.is-leaving { opacity: 0; transform: scale(.96); flex-basis: 0 !important; width: 0; min-width: 0; overflow: hidden; border: 0; }',
        '.xd-col.is-dragging { opacity: .45; }',
        '.xd-col.is-drop-before { box-shadow: inset 3px 0 0 var(--xd-blue); }',
        '.xd-col.is-drop-after { box-shadow: inset -3px 0 0 var(--xd-blue); }',
        '.xd-app.is-dragging .xd-frame { pointer-events: none; }',
        '.xd-col.is-flash .xd-col-head { animation: xd-flash 1s ease; }',
        '@keyframes xd-flash { 0% { background: rgba(29, 155, 240, .28); } 100% { background: rgba(0, 0, 0, .65); } }',
        '.xd-col-head { position: relative; flex: none; height: 54px; display: flex; align-items: center; gap: 6px; padding: 0 6px 0 4px;',
        '  border-bottom: 1px solid var(--xd-line); background: rgba(0, 0, 0, .65); backdrop-filter: blur(12px); cursor: grab; user-select: none; z-index: 2; }',
        '.xd-col-head:active { cursor: grabbing; }',
        '.xd-grip { width: 14px; display: grid; place-items: center; color: var(--xd-muted); opacity: 0; transition: opacity .15s ease; }',
        '.xd-grip .xd-ico { width: 16px; height: 16px; stroke-width: 2.6; }',
        '.xd-col-head:hover .xd-grip { opacity: .8; }',
        '.xd-back { display: none; width: 32px; height: 32px; }',
        '.xd-col.is-away .xd-back { display: grid; animation: xd-pop .25s cubic-bezier(.2, 1.4, .4, 1); }',
        '@keyframes xd-pop { from { transform: scale(.4); opacity: 0; } to { transform: none; opacity: 1; } }',
        '.xd-col-icon { position: relative; width: 32px; height: 32px; flex: none; display: grid; place-items: center; border-radius: 10px;',
        '  color: #fff; background: var(--xd-c, var(--xd-blue)); box-shadow: 0 3px 10px color-mix(in srgb, var(--xd-c, #1d9bf0) 40%, transparent); }',
        '.xd-col-icon .xd-ico { width: 17px; height: 17px; stroke-width: 2.1; }',
        '.xd-t-home { --xd-c: #1d9bf0; } .xd-t-following { --xd-c: #00ba7c; } .xd-t-notifications { --xd-c: #f91880; }',
        '.xd-t-mentions { --xd-c: #ff7a00; } .xd-t-search { --xd-c: #7856ff; } .xd-t-list { --xd-c: #00a3a3; }',
        '.xd-t-profile { --xd-c: #536471; } .xd-t-bookmarks { --xd-c: #1d9bf0; } .xd-t-explore { --xd-c: #ffad1f; }',
        '.xd-t-messages { --xd-c: #00ba7c; } .xd-t-grok { --xd-c: #3a3f47; } .xd-t-custom { --xd-c: #8b98a5; }',
        '.xd-live { position: absolute; right: -3px; top: -3px; width: 10px; height: 10px; border-radius: 50%; background: var(--xd-green);',
        '  border: 2px solid #000; display: none; }',
        '.xd-col.is-live .xd-live { display: block; animation: xd-pulse 2.4s ease-in-out infinite; }',
        '@keyframes xd-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(0, 186, 124, .6); } 60% { box-shadow: 0 0 0 6px rgba(0, 186, 124, 0); } }',
        '.xd-col-titles { flex: 1; min-width: 0; padding-left: 4px; }',
        '.xd-col-title { font-weight: 800; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
        '.xd-col-sub { font-size: 12.5px; color: var(--xd-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
        '.xd-col-sub:empty { display: none; }',
        '.xd-col-acts { display: flex; gap: 0; opacity: .55; transition: opacity .15s ease; }',
        '.xd-col-head:hover .xd-col-acts, .xd-more.is-on { opacity: 1; }',
        '.xd-col-head:hover .xd-col-acts { opacity: 1; }',
        '.xd-col-acts .xd-ibtn { width: 34px; height: 34px; }',
        '.xd-col-acts .xd-ico { width: 18px; height: 18px; }',
        '.xd-ibtn.is-spinning .xd-ico { animation: xd-spin .7s cubic-bezier(.4, 0, .2, 1); }',
        '@keyframes xd-spin { to { transform: rotate(360deg); } }',
        '.xd-col-body { position: relative; flex: 1; min-height: 0; }',
        '.xd-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #000; opacity: 0; transition: opacity .35s ease; }',
        '.xd-col.is-loaded .xd-frame { opacity: 1; }',
        '.xd-skel { position: absolute; inset: 0; padding: 14px 16px; pointer-events: none; transition: opacity .35s ease; }',
        '.xd-col.is-loaded .xd-skel { opacity: 0; }',
        '.xd-skel-row { display: flex; gap: 12px; margin-bottom: 26px; }',
        '.xd-skel-av { width: 40px; height: 40px; border-radius: 50%; flex: none; }',
        '.xd-skel-lines { flex: 1; display: flex; flex-direction: column; gap: 9px; padding-top: 3px; }',
        '.xd-skel-l1 { height: 11px; width: 45%; } .xd-skel-l2 { height: 11px; width: 92%; } .xd-skel-l3 { height: 11px; width: 70%; }',
        '.xd-skel-av, .xd-skel-l1, .xd-skel-l2, .xd-skel-l3 { border-radius: 6px; background: linear-gradient(90deg, #16181c 0%, #22262b 40%, #16181c 80%);',
        '  background-size: 300% 100%; animation: xd-shimmer 1.4s linear infinite; }',
        '@keyframes xd-shimmer { from { background-position: 100% 0; } to { background-position: -200% 0; } }',
        // menu
        '.xd-menu { position: absolute; right: 8px; top: 50px; width: 250px; padding: 12px; border-radius: 16px; z-index: 5; cursor: default;',
        '  background: rgba(22, 24, 28, .96); border: 1px solid var(--xd-line); backdrop-filter: blur(16px);',
        '  box-shadow: 0 16px 40px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .03); transform-origin: top right;',
        '  animation: xd-menu-in .18s cubic-bezier(.2, .9, .3, 1.2); }',
        '@keyframes xd-menu-in { from { opacity: 0; transform: scale(.92) translateY(-6px); } to { opacity: 1; transform: none; } }',
        '.xd-menu-label { font-size: 12px; font-weight: 700; color: var(--xd-muted); text-transform: uppercase; letter-spacing: .05em; margin: 4px 2px 6px; }',
        '.xd-seg { display: flex; padding: 3px; gap: 2px; border-radius: 12px; background: #000; border: 1px solid var(--xd-line); margin-bottom: 10px; }',
        '.xd-seg-btn { flex: 1; height: 30px; border: 0; border-radius: 9px; background: transparent; color: var(--xd-muted); font-weight: 700; font-size: 13px; cursor: pointer;',
        '  transition: background-color .15s ease, color .15s ease; }',
        '.xd-seg-btn:hover { color: var(--xd-text); }',
        '.xd-seg-btn.is-on { background: var(--xd-grad); color: #fff; box-shadow: 0 2px 8px rgba(29, 155, 240, .35); }',
        '.xd-menu-row { display: flex; gap: 6px; margin-top: 2px; }',
        '.xd-menu-btn { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; height: 36px; border-radius: 10px; border: 1px solid var(--xd-line);',
        '  background: transparent; color: var(--xd-text); font-weight: 700; font-size: 13px; cursor: pointer; text-decoration: none;',
        '  transition: background-color .15s ease, border-color .15s ease, color .15s ease; }',
        '.xd-menu-btn .xd-ico { width: 16px; height: 16px; }',
        '.xd-menu-btn:hover { background: rgba(231, 233, 234, .08); }',
        '.xd-menu-btn.is-danger { color: var(--xd-red); }',
        '.xd-menu-btn.is-danger:hover, .xd-menu-btn.is-armed { background: rgba(244, 33, 46, .12); border-color: rgba(244, 33, 46, .5); }',
        // panels
        '.xd-panel { position: absolute; left: 60px; top: 0; bottom: 0; width: 360px; z-index: 4; padding: 14px 16px; overflow-y: auto;',
        '  background: rgba(10, 11, 13, .96); border-right: 1px solid var(--xd-line); backdrop-filter: blur(18px);',
        '  box-shadow: 18px 0 50px rgba(0, 0, 0, .55); transform: translateX(-24px); opacity: 0; pointer-events: none;',
        '  transition: transform .26s cubic-bezier(.2, .9, .3, 1), opacity .2s ease; }',
        '.xd-panel.is-open { transform: none; opacity: 1; pointer-events: auto; }',
        '.xd-panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }',
        '.xd-panel-title { font-size: 20px; font-weight: 800; }',
        '.xd-panel-note { margin-top: 16px; color: var(--xd-muted); font-size: 13px; }',
        '.xd-types { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }',
        '.xd-type { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 14px 6px 12px; border-radius: 14px; cursor: pointer;',
        '  border: 1px solid var(--xd-line); background: var(--xd-raise); color: var(--xd-text); font-size: 13px; font-weight: 700;',
        '  transition: transform .15s ease, border-color .15s ease, background-color .15s ease; }',
        '.xd-type:hover { transform: translateY(-2px); border-color: color-mix(in srgb, var(--xd-c) 70%, transparent); background: color-mix(in srgb, var(--xd-c) 10%, var(--xd-raise)); }',
        '.xd-type.is-picked { border-color: var(--xd-c); background: color-mix(in srgb, var(--xd-c) 16%, var(--xd-raise)); }',
        '.xd-type.is-added { animation: xd-added .5s cubic-bezier(.2, 1.4, .4, 1); }',
        '@keyframes xd-added { 0% { transform: scale(.9); } 50% { transform: scale(1.06); box-shadow: 0 0 0 6px color-mix(in srgb, var(--xd-c) 30%, transparent); } 100% { transform: none; } }',
        '.xd-type-icon { width: 38px; height: 38px; display: grid; place-items: center; border-radius: 12px; color: #fff; background: var(--xd-c); }',
        '.xd-form { display: none; flex-wrap: wrap; gap: 8px; margin-top: 12px; }',
        '.xd-form.is-open { display: flex; animation: xd-menu-in .2s ease; }',
        '.xd-form.is-shake { animation: xd-shake .4s ease; }',
        '@keyframes xd-shake { 20%, 60% { transform: translateX(-5px); } 40%, 80% { transform: translateX(5px); } }',
        '.xd-input { flex: 1; min-width: 0; height: 42px; padding: 0 14px; border-radius: 9999px; border: 1px solid var(--xd-line); background: #000;',
        '  color: var(--xd-text); font: inherit; outline: none; transition: border-color .15s ease, box-shadow .15s ease; }',
        '.xd-input:focus { border-color: var(--xd-blue); box-shadow: 0 0 0 3px rgba(29, 155, 240, .25); }',
        '.xd-hint { width: 100%; color: var(--xd-red); font-size: 13px; }',
        '.xd-hint:empty { display: none; }',
        '.xd-cta { height: 42px; padding: 0 20px; border: 0; border-radius: 9999px; background: var(--xd-grad); color: #fff; font-weight: 800; cursor: pointer;',
        '  box-shadow: 0 4px 14px rgba(29, 155, 240, .35); transition: filter .15s ease, transform .15s ease; }',
        '.xd-cta:hover { filter: brightness(1.1); } .xd-cta:active { transform: scale(.96); }',
        '.xd-set { display: block; padding: 14px 0; border-bottom: 1px solid var(--xd-line); }',
        '.xd-set-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }',
        '.xd-set-label { font-weight: 800; }',
        '.xd-set-value { color: var(--xd-blue); font-weight: 700; font-variant-numeric: tabular-nums; flex: 1; }',
        '.xd-set-note { color: var(--xd-muted); font-size: 13px; margin-top: 6px; }',
        '.xd-set > .xd-seg { margin: 10px 0 0; }',
        '.xd-link { border: 0; background: transparent; color: var(--xd-blue); font-weight: 700; cursor: pointer; padding: 0; }',
        '.xd-range { width: 100%; accent-color: var(--xd-blue); }',
        '.xd-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; }',
        '.xd-switch { appearance: none; flex: none; width: 46px; height: 26px; border-radius: 9999px; background: #333639; position: relative; cursor: pointer;',
        '  transition: background-color .2s ease; }',
        '.xd-switch::after { content: ""; position: absolute; left: 3px; top: 3px; width: 20px; height: 20px; border-radius: 50%; background: #fff;',
        '  transition: transform .22s cubic-bezier(.2, 1.3, .4, 1); box-shadow: 0 1px 4px rgba(0, 0, 0, .4); }',
        '.xd-switch:checked { background: var(--xd-blue); }',
        '.xd-switch:checked::after { transform: translateX(20px); }',
        '.xd-reset { margin-top: 18px; width: 100%; }',
        // empty state
        '.xd-empty { position: absolute; left: 60px; right: 0; top: 0; bottom: 0; display: none; flex-direction: column; align-items: center;',
        '  justify-content: center; gap: 10px; text-align: center; }',
        '.xd-empty.is-visible { display: flex; }',
        '.xd-empty-title { font-size: 28px; font-weight: 800; }',
        '.xd-empty-sub { color: var(--xd-muted); margin-bottom: 8px; }',
        // compose
        '.xd-shade { position: absolute; inset: 0; z-index: 6; display: grid; place-items: center; background: rgba(91, 112, 131, .32);',
        '  backdrop-filter: blur(3px); opacity: 0; transition: opacity .22s ease; }',
        '.xd-shade.is-open { opacity: 1; }',
        '.xd-compose { position: relative; width: 640px; height: min(760px, 88vh); transform: translateY(16px) scale(.97);',
        '  transition: transform .26s cubic-bezier(.2, .9, .3, 1.1); }',
        '.xd-shade.is-open .xd-compose { transform: none; }',
        '.xd-compose .xd-frame { opacity: 1; background: transparent; color-scheme: dark; }',
        '@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }'
    ].join('\n');

    // ------------------------------------------------------------------ boot (last: needs everything above)
    var classic = false;
    try { classic = sessionStorage.getItem(CLASSIC_KEY) === '1'; } catch (e) { classic = false; }
    if (isTop && location.pathname.replace(/\/+$/, '') === DECK_PATH) {
        // Asking for the deck by address ends Classic X in this tab.
        try { sessionStorage.removeItem(CLASSIC_KEY); } catch (e) { /* ignore */ }
        classic = false;
    }
    var takeover = true;
    try {
        var saved = JSON.parse(GM_getValue(STORE_KEY, 'null'));
        takeover = !saved || saved.takeover !== false;
    } catch (e) { takeover = true; }
    if (isTop && shouldOpenDeck(location.pathname, takeover, classic)) bootDeck();
    else if (!isTop && String(window.name).indexOf(FRAME_PREFIX) === 0) bootColumn();
    else if (isTop && typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('Open xDeck', function () {
            try { sessionStorage.removeItem(CLASSIC_KEY); } catch (e) { /* ignore */ }
            location.assign(takeover ? '/home' : DECK_PATH);
        });
    }
})();
