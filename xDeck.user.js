// ==UserScript==
// @name         xDeck – multi-column X dashboard
// @namespace    https://github.com/abd3lraouf
// @version      0.7.6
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
    var MIN_W = 260, MAX_W = 1600;
    var FIT_MIN = 320;   // "Fill the screen" shrinks a column no further than this per post row
    var REFRESH_STEPS = [0, 60, 120, 300, 900];
    var GRID_STEPS = [1, 2, 3, 4, 5, 6];
    var SCALE_STEPS = [0.85, 1, 1.15, 1.3];
    var SCREEN_STEPS = [0, 3, 4, 5, 6, 7, 8];
    /** Posts per row: For you shows two side by side by default. */
    /** For you and Following share one layout: 2 posts per row to start. */
    function defaultGrid(type) { return type === 'home' || type === 'following' ? 2 : 1; }

    var TYPES = {
        home:          { label: 'For you',       icon: 'home',     path: '/home', tab: 0, desc: 'Posts picked for you' },
        following:     { label: 'Following',     icon: 'users',    path: '/home', tab: 1, desc: 'Posts from accounts you follow' },
        notifications: { label: 'Notifications', icon: 'bell',     path: '/notifications', desc: 'Likes, replies, follows' },
        mentions:      { label: 'Mentions',      icon: 'at',       path: '/notifications/mentions', desc: 'Posts that mention you' },
        search:        { label: 'Search',        icon: 'search',   input: 'query',  placeholder: 'Words, #tags, from:user …', desc: 'Live results for words or tags' },
        list:          { label: 'List',          icon: 'list',     input: 'list',   placeholder: 'List link or ID', desc: 'One of your lists' },
        profile:       { label: 'Profile',       icon: 'user',     input: 'handle', placeholder: '@handle', desc: 'Posts from one account' },
        bookmarks:     { label: 'Bookmarks',     icon: 'bookmark', path: '/i/bookmarks', desc: 'Posts you saved' },
        explore:       { label: 'Explore',       icon: 'hash',     path: '/explore', desc: 'Trends and news' },
        messages:      { label: 'Messages',      icon: 'mail',     path: '/messages', desc: 'Your conversations' },
        grok:          { label: 'Grok',          icon: 'spark',    path: '/i/grok', desc: 'Chat with Grok' },
        custom:        { label: 'Any X page',    icon: 'link',     input: 'url',    placeholder: 'x.com link or /path', desc: 'Paste a link to any x.com page' }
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
            title: columnTitle(type, value), path: path, width: 'm', refresh: 0, grid: defaultGrid(type), scale: 1 };
    }

    function defaultState() {
        return { version: 1, layout: 2, zoom: 0, fit: true, takeover: true, perScreen: 0, columns: ['home', 'following', 'notifications', 'bookmarks'].map(function (t) {
            return makeColumn(t, '');
        }) };
    }

    /** Validates stored state; anything odd falls back to safe values. */
    function normalizeState(raw) {
        var base = defaultState();
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.columns)) return base;
        var out = { version: 1, layout: 2, zoom: 0, fit: raw.fit !== false, takeover: raw.takeover !== false,
            perScreen: SCREEN_STEPS.indexOf(Number(raw.perScreen)) >= 0 ? Number(raw.perScreen) : 0, columns: [] };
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
                refresh: REFRESH_STEPS.indexOf(Number(c.refresh)) >= 0 ? Number(c.refresh) : 0,
                grid: GRID_STEPS.indexOf(Number(c.grid)) >= 0 ? Number(c.grid) : defaultGrid(c.type),
                scale: SCALE_STEPS.indexOf(Number(c.scale)) >= 0 ? Number(c.scale) : 1,
                px: cleanWidth(c.px) });
        });
        // Decks saved before Following shared the For you layout: give Following the same posts per row once.
        if (!(Number(raw.layout) >= 2)) {
            var home = out.columns.filter(function (c) { return c.type === 'home'; })[0];
            out.columns.forEach(function (c) {
                if (c.type === 'following' && c.grid <= 1) c.grid = home ? home.grid : defaultGrid('following');
            });
        }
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

    /**
     * Masonry step for X's virtualized timeline. Each post goes into the
     * shortest sub-column. X places post i at the sum of the heights the
     * posts before it report, so each post reports how far the shortest
     * sub-column moved: X's positions then equal the masonry tops and the
     * right posts stay loaded while scrolling. X ignores a 0 px height, so
     * the report is at least 1 px.
     * bottoms: sub-column bottoms before this post. Returns the new state.
     */
    function masonryStep(bottoms, height) {
        var col = 0;
        for (var i = 1; i < bottoms.length; i++) if (bottoms[i] < bottoms[col] - 0.5) col = i;
        var top = bottoms[col];
        var next = bottoms.slice();
        next[col] = top + Math.max(0, Math.ceil(height || 0));
        var before = Math.min.apply(null, bottoms), after = Math.min.apply(null, next);
        return { col: col, top: top, report: Math.max(1, after - before), bottoms: next };
    }

    /** A stored column width: whole pixels between MIN_W and MAX_W, or 0 for automatic. */
    function cleanWidth(v) {
        var n = Math.round(Number(v));
        return isFinite(n) && n >= MIN_W && n <= MAX_W ? n : 0;
    }

    /**
     * Width per sub-column while dragging a column's edge.
     * startTotal: the column's width when the drag began (deck pixels),
     * dx: how far the mouse moved (screen pixels), zoom: deck zoom,
     * span: posts per row. Returns whole pixels, kept between MIN_W and MAX_W.
     */
    function resizeWidth(startTotal, dx, zoom, span) {
        var per = (startTotal + dx / (zoom || 1)) / (span || 1);
        return Math.max(MIN_W, Math.min(MAX_W, Math.round(per)));
    }

    /** Which width button is lit: a preset that matches, 'auto', or none for a dragged width. */
    function widthKey(px) {
        if (!px) return 'auto';
        for (var k in WIDTHS) if (WIDTHS[k] === px) return k;
        return null;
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
            WIDTHS: WIDTHS, REFRESH_STEPS: REFRESH_STEPS, GRID_STEPS: GRID_STEPS, defaultGrid: defaultGrid,
            masonryStep: masonryStep, SCALE_STEPS: SCALE_STEPS, SCREEN_STEPS: SCREEN_STEPS,
            resizeWidth: resizeWidth, widthKey: widthKey, cleanWidth: cleanWidth, WIDTHS: WIDTHS };
        return;
    }

    // ------------------------------------------------------------------ column frame
    function bootColumn() {
        var css = [
            'html { scrollbar-width: thin; scrollbar-color: rgba(113, 118, 123, .45) transparent; }',
            // X's mobile bottom tab bar and floating Post button (the deck has its own)
            'div.fixed.inset-x-0.bottom-0.z-30 { display: none !important; }',
            // the newer narrow-page version of that bar (tabs and Post button, below 640 px)
            'div.contents[class~="sm:hidden"]:has(nav a[href="/explore"]), div.contents[class~="sm:hidden"]:has(nav a[href="/home"]) { display: none !important; }',
            // Home header row with the account avatar, X logo and Subscribe
            'main header > div:has(> a[aria-label="X"]) { display: none !important; }',
            // X's own left icon bar (tablet layout) – the deck has a rail already
            'div.hidden:has(> div nav[aria-label="Primary"]), div.hidden:has(> div > div > nav) { display: none !important; }',
            // let the timeline use the whole column instead of X's 600 px
            ':has(main), main { --x-main-column-width: 100% !important; --x-timeline-max-width: 100% !important; }',
            // grid: several posts per row (data-xdeck-grid is set by the deck)
            // (height and position of each post come from per-index rules, see startGrid)
            'html[data-xdeck-grid="2"] main ul[data-xg-list] > li[data-index] { width: 50% !important; }',
            'html[data-xdeck-grid="3"] main ul[data-xg-list] > li[data-index] { width: 33.3333% !important; }',
            'html[data-xdeck-grid="4"] main ul[data-xg-list] > li[data-index] { width: 25% !important; }',
            'html[data-xdeck-grid="5"] main ul[data-xg-list] > li[data-index] { width: 20% !important; }',
            'html[data-xdeck-grid="6"] main ul[data-xg-list] > li[data-index] { width: 16.6667% !important; }',
            // X caps its page at 1024 / 1280 px; a wide column uses all of its width
            'body div.mx-auto:has(main) { max-width: none !important; }',
            // Grok and Chat bubbles in the corner of every column
            'div.fixed.pointer-events-none.z-40 > :is([aria-label="Grok"], [aria-label="Expand Grok"], [aria-label="Chat"]),',
            'div.fixed.pointer-events-none.z-40 > *:has(:is([aria-label="Grok"], [aria-label="Expand Grok"], [aria-label="Chat"])) { display: none !important; }',
            'html[data-xdeck-grid] main ul[data-xg-list] > li[data-index] > * { box-shadow: var(--xg-line, none); }'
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
        if (window.name !== FRAME_PREFIX + 'compose') startGrid();
    }

    /**
     * Lays X's timeline out as masonry sub-columns (see masonryStep).
     *
     * Height and position of each post live in a stylesheet rule keyed by
     * data-index, not in the post's own style. When X mounts a post again
     * (scrolling back up), it reads the post's offsetHeight at once, before
     * any observer or animation frame can run. With inline styles that read
     * gave the natural height, X's positions grew by thousands of pixels, it
     * drew the wrong posts and scrolled to "compensate". A rule keyed by
     * data-index applies the moment the element is inserted.
     */
    function startGrid() {
        var queued = false;
        var active = 1;
        var heights = {};   // data-index -> content height
        var keys = {};      // data-index -> post key, to notice X inserting posts at the top
        var states = {};    // data-index -> sub-column bottoms after that post
        var cells = {};     // data-index -> CSSStyleRule
        var sheet = null;
        var listWidth = 0;
        var mounted = typeof WeakMap === 'function' ? new WeakMap() : null;  // li -> {t: mount time, ok: measured fully}
        var seen = typeof WeakSet === 'function' ? new WeakSet() : null;
        var ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
        var SETTLE_MS = 1500;
        function perRow() {
            var v = parseInt(document.documentElement && document.documentElement.getAttribute('data-xdeck-grid'), 10);
            return GRID_STEPS.indexOf(v) > 0 ? v : 1;
        }
        function ty(li) {
            var m = /translateY\((-?[\d.]+)px\)/.exec(li.style.transform || '');
            return m ? parseFloat(m[1]) : null;
        }
        function keyOf(li) {
            var a = li.querySelector('a[href*="/status/"]');
            return a ? a.getAttribute('href') : (li.textContent || '').slice(0, 40);
        }
        function getSheet() {
            if (sheet && sheet.ownerNode && sheet.ownerNode.isConnected) return sheet;
            var s = document.createElement('style');
            s.id = 'xdeck-grid-cells';
            document.documentElement.appendChild(s);
            sheet = s.sheet;
            cells = {};
            return sheet;
        }
        function setProp(style, name, value) {
            if (style.getPropertyValue(name) !== value || style.getPropertyPriority(name) !== 'important') {
                style.setProperty(name, value, 'important');
            }
        }
        function cell(idx, height, col, top) {
            var r = cells[idx];
            if (!r) {
                var sh = getSheet();
                var at = sh.insertRule('html[data-xdeck-grid] main ul[data-xg-list] > li[data-index="' + idx + '"] {}', sh.cssRules.length);
                r = cells[idx] = sh.cssRules[at];
            }
            setProp(r.style, 'height', height + 'px');
            setProp(r.style, 'transform', 'translate(' + (col * 100) + '%, ' + top + 'px)');
            setProp(r.style, '--xg-line', col > 0 ? 'inset 1px 0 0 rgb(47, 51, 54)' : 'none');
        }
        function reset() {
            heights = {}; keys = {}; states = {}; cells = {};
            if (sheet) while (sheet.cssRules.length) sheet.deleteRule(sheet.cssRules.length - 1);
        }
        /** Content height of a post. A post mounted again keeps its known height until it is drawn fully again. */
        function measure(idx, li) {
            var h = li.firstElementChild ? li.firstElementChild.getBoundingClientRect().height : 0;
            var known = heights[idx];
            var m = mounted && mounted.get(li);
            if (mounted && !m) { m = { t: Date.now(), ok: known == null }; mounted.set(li, m); }
            if (known == null) return h;
            if (m && !m.ok) {
                if (h >= known - 0.5 || Date.now() - m.t > SETTLE_MS) m.ok = true;
                else return known;
            }
            return h > 0 ? h : known;
        }
        function layout() {
            queued = false;
            var k = perRow();
            if (k !== active) { reset(); active = k; }
            if (k < 2) return;
            var ul = document.querySelector('main ul:has(> li[data-index])');
            if (!ul) return;
            if (!ul.hasAttribute('data-xg-list')) ul.setAttribute('data-xg-list', '');
            var w = ul.clientWidth;
            if (w !== listWidth) {   // other widths, other heights
                listWidth = w;
                heights = {};
                if (mounted) mounted = new WeakMap();
            }
            var byIndex = {}, list = [];
            var kids = ul.children;
            for (var i = 0; i < kids.length; i++) {
                var n = parseInt(kids[i].getAttribute('data-index'), 10);
                if (isNaN(n)) continue;
                byIndex[n] = kids[i];
                list.push(n);
            }
            if (!list.length) return;
            list.sort(function (a, b) { return a - b; });
            // Posts inserted at the top shift every index: start over.
            for (var c = 0; c < list.length; c++) {
                var key = keyOf(byIndex[list[c]]);
                if (keys[list[c]] && keys[list[c]] !== key) { reset(); break; }
            }
            var first = list[0], last = list[list.length - 1];
            var state = first === 0 ? null : states[first - 1];
            if (!state) {
                var seed = first === 0 ? 0 : (ty(byIndex[first]) || 0);
                state = [];
                for (var z = 0; z < k; z++) state.push(seed);
            }
            for (var idx = first; idx <= last; idx++) {
                var li = byIndex[idx];
                if (li) {
                    if (ro && seen && li.firstElementChild && !seen.has(li.firstElementChild)) {
                        seen.add(li.firstElementChild);
                        ro.observe(li.firstElementChild);
                    }
                    heights[idx] = measure(idx, li);
                    keys[idx] = keyOf(li);
                }
                var step = masonryStep(state, heights[idx] || 0);
                states[idx] = step.bottoms;
                state = step.bottoms;
                if (li) cell(idx, step.report, step.col, step.top);
            }
        }
        function schedule() {
            if (queued) return;
            queued = true;
            // Chrome sends no animation frames to a hidden or minimised window, but X keeps adding posts
            if (document.hidden) setTimeout(layout, 50);
            else requestAnimationFrame(layout);
        }
        // New posts are laid out in the same task X added them, before X's
        // ResizeObserver sees them; everything else waits for the next frame.
        var mo = new MutationObserver(function (records) {
            for (var i = 0; i < records.length; i++) {
                var r = records[i];
                var now = r.type === 'childList'
                    ? r.addedNodes.length > 0 && r.target.nodeType === 1 && r.target.matches('main ul')
                    : r.attributeName === 'data-xdeck-grid';
                if (now) { layout(); return; }
            }
            schedule();
        });
        var watch = function () {
            if (!document.documentElement) return false;
            mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true,
                attributeFilter: ['style', 'data-xdeck-grid'] });
            return true;
        };
        if (!watch()) document.addEventListener('readystatechange', function once() {
            if (watch()) document.removeEventListener('readystatechange', once);
        });
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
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
        home: 'M12 2.8l-9 7v11.4h6.5v-6.7h5v6.7H21V9.8z',
        users: 'M16 20v-1.5a4 4 0 00-4-4H6a4 4 0 00-4 4V20M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM22 20v-1.5a4 4 0 00-3-3.85M16 4.15a3.5 3.5 0 010 6.7',
        bell: 'M18 8.5a6 6 0 10-12 0c0 7-3 8.5-3 8.5h18s-3-1.5-3-8.5M13.7 21a2 2 0 01-3.4 0',
        at: 'M16 12a4 4 0 11-8 0 4 4 0 018 0zM16 12v1.5a2.5 2.5 0 005 0V12a9 9 0 10-3.6 7.2',
        search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20.5 20.5l-4.3-4.3',
        list: 'M6.5 3h11A1.5 1.5 0 0119 4.5v15a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 015 19.5v-15A1.5 1.5 0 016.5 3zM8.5 8h7M8.5 12h7M8.5 16h4',
        user: 'M20 21v-1.5a4 4 0 00-4-4H8a4 4 0 00-4 4V21M12 11.5a4 4 0 100-8 4 4 0 000 8z',
        bookmark: 'M18.5 21L12 16.5 5.5 21V5a2 2 0 012-2h9a2 2 0 012 2z',
        hash: 'M4.5 9h16M3.5 15h16M10.5 3l-2 18M15.5 3l-2 18',
        mail: 'M3.5 5.5h17v13h-17zM3.5 6.5l8.5 6.5 8.5-6.5',
        spark: 'M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9zM19 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
        link: 'M10 13.5a4.5 4.5 0 006.4.4l3-3a4.5 4.5 0 00-6.4-6.4l-1.5 1.5M14 10.5a4.5 4.5 0 00-6.4-.4l-3 3a4.5 4.5 0 006.4 6.4l1.5-1.5',
        plus: 'M12 5v14M5 12h14',
        minus: 'M5 12h14',
        deck: 'M4 4.5h4.5v15H4zM10.25 4.5h4.5v15h-4.5zM16.5 4.5H21v9h-4.5z',
        back: 'M14.5 18l-6-6 6-6',
        top: 'M12 19V6M6 11.5l6-6 6 6',
        refresh: 'M20 12a8 8 0 11-2.6-5.9L20 8.5M20 3.5v5h-5',
        more: 'M6 12h.01M12 12h.01M18 12h.01',
        close: 'M17 7L7 17M7 7l10 10',
        sliders: 'M5 20v-6M5 10V4M12 20v-8M12 8V4M19 20v-4M19 12V4M2.5 14h5M9.5 8h5M16.5 16h5',
        gear: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.6 15a1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z',
        zoom: 'M10.5 17.5a7 7 0 100-14 7 7 0 000 14zM20.5 20.5l-5-5M10.5 7.5v6M7.5 10.5h6',
        pen: 'M4 20h4L19 9a2.8 2.8 0 00-4-4L4 16zM13.5 6.5l4 4',
        feather: 'M20.5 3.5C13 4 7.5 8.5 6 16l-2.5 4.5M6 16c5 .5 9.5-2.5 11-7.5M9 12.5h6.5',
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
            if (ev.key === 'Escape') { self.closeFloating(true); self.closeCompose(); return; }
            self.handleKey(ev);
        });
        // anything floating closes on a press outside it
        document.addEventListener('pointerdown', function (ev) {
            var t = ev.target;
            if (!t || !t.closest) return;
            if (!t.closest('.xd-menu, .xd-more')) self.closeMenus();
            if (!t.closest('.xd-pop, .xd-zoom-chip, .xd-search-btn')) self.closePops();
            if (self.panel && !t.closest('.xd-panel, [data-panel]')) self.closePanel();
        }, true);
        // a press inside a column goes to its frame: the deck only sees its window lose focus
        window.addEventListener('blur', function () {
            setTimeout(function () {
                var a = document.activeElement;
                if (a && a.tagName === 'IFRAME' && a.name !== FRAME_PREFIX + 'compose') self.closeFloating(true);
            }, 0);
        });
        var navQueued = false;
        // The wheel over a column header (outside X's page) scrolls the deck sideways.
        this.strip.addEventListener('wheel', function (ev) {
            var s = self.strip;
            if (ev.ctrlKey || s.scrollWidth <= s.clientWidth + 1) return;
            if (Math.abs(ev.deltaX) >= Math.abs(ev.deltaY)) return;
            if (!ev.target.closest || !ev.target.closest('.xd-col-head')) return;
            ev.preventDefault();
            var d = ev.deltaMode === 1 ? ev.deltaY * 40 : ev.deltaMode === 2 ? ev.deltaY * s.clientWidth : ev.deltaY;
            s.scrollBy({ left: d, behavior: 'instant' });
        }, { passive: false });
        this.strip.addEventListener('scroll', function () {
            if (navQueued) return;
            navQueued = true;
            requestAnimationFrame(function () { navQueued = false; self.updateNavVisible(); });
        }, { passive: true });
        this.bindTips();
        window.addEventListener('resize', function () { if (!self.state.zoom) self.applyZoom(); });
        setInterval(function () { self.tick(); self.updateNavVisible(); }, 1000);
    };

    Deck.prototype.applyZoom = function () {
        var z = this.zoom();
        document.documentElement.style.setProperty('--xd-zoom', String(z));
        this.app.style.zoom = String(z);
        // Columns on screen: N single columns fill the visible width exactly.
        var n = this.state.perScreen;
        this.unit = n ? Math.max(260, Math.floor((window.innerWidth / z - 73) / n)) : 0;
        this.app.classList.toggle('is-fit', !!this.state.fit && !n);
        for (var id in this.cols) this.sizeColumn(this.cols[id]);
        if (this.zoomLabel) this.zoomLabel.textContent = String(Math.round(z * 100));
        if (this.syncZoomPop) this.syncZoomPop();
    };

    Deck.prototype.stepZoom = function (dir) {
        var z = Math.round(this.zoom() * 100) + dir * 10;
        this.state.zoom = Math.max(75, Math.min(200, z)) / 100;
        this.save();
        this.applyZoom();
    };

    /** A rail button with a styled tooltip (data-tip) and an optional shortcut (data-key). */
    Deck.prototype.railButton = function (name, label, key, cls, onClick) {
        var b = iconButton(name, label, cls);
        b.removeAttribute('title');
        b.setAttribute('data-tip', label);
        if (key) b.setAttribute('data-key', key);
        b.addEventListener('click', onClick);
        return b;
    };

    Deck.prototype.buildRail = function () {
        var self = this;
        var rail = el('nav', 'xd-rail');
        rail.setAttribute('aria-label', 'xDeck');
        var logo = el('div', 'xd-logo');
        logo.appendChild(icon('deck'));
        logo.setAttribute('data-tip', 'xDeck');
        rail.appendChild(logo);
        rail.appendChild(this.railButton('feather', 'Post', 'N', 'xd-rail-primary', function () { self.openCompose(); }));
        var add = this.railButton('plus', 'Add column', 'A', 'xd-rail-add', function () { self.togglePanel('add'); });
        add.setAttribute('data-panel', 'add');
        rail.appendChild(add);
        var search = this.railButton('search', 'Search', '/', 'xd-search-btn', function () { self.toggleSearchPop(search); });
        this.searchBtn = search;
        rail.appendChild(search);
        this.navList = el('div', 'xd-rail-cols');
        rail.appendChild(this.navList);
        rail.appendChild(el('div', 'xd-rail-space'));
        var foot = el('div', 'xd-rail-foot');
        foot.appendChild(this.railButton('refresh', 'Refresh all columns', 'R', '', function () {
            for (var id in self.cols) self.refreshColumn(self.cols[id], true);
        }));
        var zb = el('button', 'xd-ibtn xd-zoom-chip');
        zb.type = 'button';
        zb.setAttribute('aria-label', 'Zoom and layout');
        zb.setAttribute('data-tip', 'Zoom and layout');
        zb.setAttribute('data-key', '+ −');
        this.zoomLabel = el('span', 'xd-zoom-num', '100');
        zb.appendChild(this.zoomLabel);
        zb.appendChild(el('span', 'xd-zoom-pct', '%'));
        zb.addEventListener('click', function () { self.toggleZoomPop(zb); });
        foot.appendChild(zb);
        var settings = this.railButton('gear', 'Settings', ',', '', function () { self.togglePanel('settings'); });
        settings.setAttribute('data-panel', 'settings');
        foot.appendChild(settings);
        foot.appendChild(this.railButton('external', 'Classic X in this tab', '', '', function () {
            try { sessionStorage.setItem(CLASSIC_KEY, '1'); } catch (e) { /* ignore */ }
            location.assign('/home');
        }));
        rail.appendChild(foot);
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
            var b = el('button', 'xd-ibtn xd-rail-col xd-t-' + c.type);
            b.type = 'button';
            b.setAttribute('aria-label', c.title);
            b.setAttribute('data-tip', c.title + (c.grid > 1 ? ' · ' + c.grid + ' per row' : ''));
            if (i < 9) b.setAttribute('data-key', String(i + 1));
            b.setAttribute('data-id', c.id);
            b.appendChild(icon(TYPES[c.type].icon));
            b.appendChild(el('span', 'xd-rail-num', String(i + 1)));
            b.addEventListener('click', function () { self.revealColumn(c.id, true); });
            self.navList.appendChild(b);
        });
        this.updateNavVisible();
    };

    /** Marks the rail buttons of the columns that are on screen. */
    Deck.prototype.updateNavVisible = function () {
        if (!this.navList || !this.strip) return;
        var sr = this.strip.getBoundingClientRect();
        var items = this.navList.children;
        for (var i = 0; i < items.length; i++) {
            var rt = this.cols[items[i].getAttribute('data-id')];
            var on = false;
            if (rt) {
                var r = rt.root.getBoundingClientRect();
                var seen = Math.min(r.right, sr.right) - Math.max(r.left, sr.left);
                on = r.width > 0 && seen >= Math.min(r.width, sr.width) * 0.5;
            }
            items[i].classList.toggle('is-visible', on);
        }
    };

    // ---------------------------------------------------------------- columns
    Deck.prototype.mountColumn = function (col, animate) {
        var self = this;
        var rt = { col: col, base: col.path, stack: [col.path], lastPath: col.path, loadedAt: 0, lastRefresh: Date.now(),
            hover: false, tabDone: false, loaded: false, tabClickAt: 0 };
        var root = el('section', 'xd-col' + (animate && !reducedMotion() ? ' is-entering' : ''));
        root.setAttribute('data-id', col.id);
        var head = el('header', 'xd-col-head');
        var grip = el('span', 'xd-grip');
        grip.appendChild(icon('grip'));
        head.appendChild(grip);
        var badge = el('span', 'xd-col-icon xd-t-' + col.type);
        badge.appendChild(icon(TYPES[col.type].icon));
        head.appendChild(badge);
        var titles = el('div', 'xd-col-titles');
        rt.titleEl = el('div', 'xd-col-title', col.title);
        rt.subEl = el('div', 'xd-col-sub', TYPES[col.type].input ? TYPES[col.type].label : '');
        var titleRow = el('div', 'xd-col-titlerow');
        titleRow.appendChild(rt.titleEl);
        rt.spanEl = el('span', 'xd-span');
        titleRow.appendChild(rt.spanEl);
        titles.appendChild(titleRow);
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
        var sub = el('div', 'xd-sub');
        rt.subMinus = iconButton('minus', 'One column less', 'xd-sub-minus');
        rt.subPlus = iconButton('plus', 'Add a column to this one (one more post per row)', 'xd-sub-plus');
        rt.subMinus.addEventListener('click', function (ev) { ev.stopPropagation(); self.setGrid(rt, (rt.col.grid || 1) - 1); });
        rt.subPlus.addEventListener('click', function (ev) { ev.stopPropagation(); self.setGrid(rt, (rt.col.grid || 1) + 1); });
        sub.appendChild(rt.subMinus);
        sub.appendChild(rt.subPlus);
        head.appendChild(sub);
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
        this.bindDrag(rt, head);
        var grabber = el('div', 'xd-resize');
        grabber.title = 'Drag to resize · double-click for automatic width';
        grabber.appendChild(el('span', 'xd-resize-bar'));
        rt.sizeTip = el('div', 'xd-size-tip');
        root.appendChild(grabber);
        root.appendChild(rt.sizeTip);
        this.bindResize(rt, grabber);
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

    /** A column with 2 posts per row is two columns wide, so every sub-column matches the others. */
    Deck.prototype.sizeColumn = function (rt) {
        var span = rt.col.grid || 1;
        var w = (rt.col.px || (this.state.perScreen ? this.unit : (WIDTHS[rt.col.width] || WIDTHS.m))) * span;
        rt.root.style.setProperty('--xd-w', w + 'px');
        // A column given a width keeps it while there is room; "Fill the screen" stretches only the
        // automatic ones, and shrinks every column when they don't fit (see FIT_MIN).
        rt.root.classList.toggle('is-sized', !!rt.col.px);
        rt.root.style.setProperty('--xd-span', String(span));
        rt.root.classList.toggle('is-wide', span > 1);
        if (rt.spanEl) rt.spanEl.textContent = span > 1 ? span + '×' : '';
        if (rt.subPlus) {
            rt.subPlus.disabled = span >= GRID_STEPS[GRID_STEPS.length - 1];
            rt.subMinus.classList.toggle('is-hidden', span <= 1);
        }
    };

    /** Posts per row for one column (1-6): the column grows or shrinks by one normal width. */
    Deck.prototype.setGrid = function (rt, v) {
        v = Math.max(GRID_STEPS[0], Math.min(GRID_STEPS[GRID_STEPS.length - 1], v));
        var old = rt.col.grid || 1;
        if (v === old) return;
        rt.col.grid = v;
        this.save();
        this.applyGrid(rt);
        this.sizeColumn(rt);
        this.renderNav();
        var seg = document.querySelector('.xd-menu[data-for="' + rt.col.id + '"] .xd-grid-seg');
        if (seg) {
            var all = seg.querySelectorAll('.xd-seg-btn');
            for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-on', all[i].getAttribute('data-v') === String(v));
        }
        if (rt.spanEl) {
            rt.spanEl.classList.remove('is-bump');
            void rt.spanEl.offsetWidth;
            rt.spanEl.classList.add('is-bump');
        }
        var self = this;
        // keep the grown column in view once its width has animated
        if (v > old) setTimeout(function () { self.revealColumn(rt.col.id, false); }, 340);
    };

    /** Text size inside one column (CSS zoom of the X page). */
    Deck.prototype.applyScale = function (rt) {
        var doc = this.frameDoc(rt);
        if (!doc || !doc.documentElement) return;
        var want = rt.col.scale && rt.col.scale !== 1 ? String(rt.col.scale) : '';
        if (doc.documentElement.style.zoom !== want) doc.documentElement.style.zoom = want;
    };

    Deck.prototype.applyOrder = function () {
        var self = this;
        var n = this.state.columns.length;
        this.state.columns.forEach(function (c, i) {
            var rt = self.cols[c.id];
            if (!rt) return;
            rt.root.style.order = String(i);
            // the last column's resize handle stays inside the deck, so nothing pokes out sideways
            rt.root.classList.toggle('is-last', i === n - 1);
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

    /**
     * The deck page stops X before its stylesheet loads, so it lacks X's font.
     * Copies only the TwitterChirp @font-face rules from the stylesheet a
     * column loaded (same files, already cached by the browser).
     */
    Deck.prototype.adoptFont = function (doc) {
        if (this.fontDone || !doc) return;
        var link = doc.querySelector('link[rel="stylesheet"][href^="https://abs.twimg.com/"]');
        if (!link) return;
        this.fontDone = true;
        fetch(link.href, { credentials: 'omit' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (css) {
            var faces = (css.match(/@font-face\{[^{}]*\}/g) || []).filter(function (f) {
                return /font-family:\s*["']?TwitterChirp/.test(f) && !/url\((?!https:\/\/abs\.twimg\.com\/)/.test(f);
            });
            if (!faces.length) return;
            var st = document.createElement('style');
            st.id = 'xdeck-font';
            st.textContent = faces.join('\n');
            document.head.appendChild(st);
        }).catch(function () { /* the system font stays */ });
    };

    Deck.prototype.onFrameLoad = function (rt) {
        if (!rt.frame.getAttribute('src')) return;
        this.adoptFont(this.frameDoc(rt));
        rt.loaded = true;
        rt.loadedAt = Date.now();
        rt.settling = true;
        rt.tabDone = false;
        rt.root.classList.add('is-loaded');
        this.selectTab(rt);
        this.applyGrid(rt);
        this.applyScale(rt);
        this.bindFrame(rt);
    };

    /** Grid only on the column's own page, not when a post is open in it. */
    Deck.prototype.applyGrid = function (rt) {
        var doc = this.frameDoc(rt);
        if (!doc || !doc.documentElement) return;
        var k = rt.col.grid || 1;
        var want = k > 1 && !rt.root.classList.contains('is-away') ? String(k) : null;
        var have = doc.documentElement.getAttribute('data-xdeck-grid');
        if (want === have) return;
        if (want) doc.documentElement.setAttribute('data-xdeck-grid', want);
        else doc.documentElement.removeAttribute('data-xdeck-grid');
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
            this.applyGrid(rt);
            this.applyScale(rt);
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

    /**
     * "Fill the screen": a column added or removed shares the width out again,
     * so dragged widths go back to automatic and every post row is as wide as the next.
     */
    Deck.prototype.shareEvenly = function () {
        if (!this.state.fit || this.state.perScreen) return;
        for (var i = 0; i < this.state.columns.length; i++) {
            var c = this.state.columns[i];
            if (!c.px) continue;
            c.px = 0;
            if (this.cols[c.id]) this.sizeColumn(this.cols[c.id]);
        }
    };

    Deck.prototype.addColumn = function (type, value) {
        var col = makeColumn(type, value);
        if (!col) return false;
        this.state.columns.push(col);
        this.shareEvenly();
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
        this.shareEvenly();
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
    /**
     * Pointer drag: the column lifts and follows the mouse, the others slide
     * aside, a glowing slot shows where it lands, and it settles with a spring.
     * Columns move by CSS order only, so the frames never reload.
     */
    /** Drag the right edge of a column to set its width; double-click returns to automatic. */
    Deck.prototype.bindResize = function (rt, grabber) {
        var self = this;
        grabber.addEventListener('dblclick', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            rt.col.px = 0;
            self.save();
            self.sizeColumn(rt);
            self.syncWidthButtons(rt);
        });
        grabber.addEventListener('pointerdown', function (ev) {
            if (ev.button !== 0) return;
            ev.preventDefault();
            ev.stopPropagation();
            self.closeMenus();
            var z = self.zoom();
            var span = rt.col.grid || 1;
            var startX = ev.clientX;
            var startTotal = rt.root.getBoundingClientRect().width / z;
            var last = null;
            try { grabber.setPointerCapture(ev.pointerId); } catch (e) { /* old browsers */ }
            self.app.classList.add('is-resizing');
            rt.root.classList.add('is-resizing', 'no-anim');
            function show(px) {
                rt.sizeTip.textContent = (span > 1 ? span + ' × ' : '') + px + ' px';
            }
            show(Math.round(startTotal / span));
            function move(e) {
                var px = resizeWidth(startTotal, e.clientX - startX, z, span);
                if (px === last) return;
                last = px;
                rt.col.px = px;
                self.sizeColumn(rt);
                show(px);
                // keep the edge in view when it passes the right side of the deck
                var sr = self.strip.getBoundingClientRect();
                if (e.clientX > sr.right - 40) self.strip.scrollLeft += 24;
            }
            var done = false;
            function end(e) {
                if (done) return;
                done = true;
                // the release point decides, even if the last move was merged away
                if (e && e.type === 'pointerup') move(e);
                grabber.removeEventListener('pointermove', move);
                grabber.removeEventListener('pointerup', end);
                grabber.removeEventListener('pointercancel', end);
                grabber.removeEventListener('lostpointercapture', end);
                self.app.classList.remove('is-resizing');
                rt.root.classList.remove('is-resizing');
                setTimeout(function () { rt.root.classList.remove('no-anim'); }, 30);
                if (last !== null) self.save();
                self.syncWidthButtons(rt);
            }
            grabber.addEventListener('pointermove', move);
            grabber.addEventListener('pointerup', end);
            grabber.addEventListener('pointercancel', end);
            grabber.addEventListener('lostpointercapture', end);
        });
    };

    /** Lights the matching width button in an open column menu. */
    Deck.prototype.syncWidthButtons = function (rt) {
        var seg = document.querySelector('.xd-menu[data-for="' + rt.col.id + '"] .xd-width-seg');
        if (!seg) return;
        var key = widthKey(rt.col.px);
        var all = seg.querySelectorAll('.xd-seg-btn');
        for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-on', all[i].getAttribute('data-v') === key);
    };

    Deck.prototype.bindDrag = function (rt, head) {
        var self = this;
        head.addEventListener('pointerdown', function (ev) {
            if (ev.button !== 0 || self.drag) return;
            if (ev.target.closest && ev.target.closest('button, a, input, .xd-menu')) return;
            self.beginDrag(rt, head, ev);
        });
    };

    Deck.prototype.beginDrag = function (rt, head, ev) {
        var self = this;
        var z = this.zoom();
        var strip = this.strip;
        var order = [];
        this.state.columns.forEach(function (c) { if (self.cols[c.id]) order.push(self.cols[c.id]); });
        var from = order.indexOf(rt);
        if (from < 0) return;
        var d = { rt: rt, from: from, target: from, started: false, startX: ev.clientX, lastX: ev.clientX,
            pid: ev.pointerId, slots: null, slot: null, raf: 0 };
        this.drag = d;
        var toContent = function (clientX) {
            var sr = strip.getBoundingClientRect();
            return (clientX - sr.left) / z + strip.scrollLeft;
        };
        var measure = function () {
            var sr = strip.getBoundingClientRect();
            d.slots = order.map(function (o) {
                var r = o.root.getBoundingClientRect();
                return { rt: o, left: (r.left - sr.left) / z + strip.scrollLeft, width: r.width / z };
            });
            d.x0 = toContent(d.startX);
        };
        var start = function () {
            d.started = true;
            measure();
            try { head.setPointerCapture(d.pid); } catch (e) { /* ignore */ }
            self.closeMenus();
            self.app.classList.add('is-dragging');
            rt.root.classList.add('is-lifted');
            var slot = el('div', 'xd-slot');
            var me = d.slots[from];
            slot.style.left = me.left + 'px';
            slot.style.width = me.width + 'px';
            strip.appendChild(slot);
            d.slot = slot;
            loop();
        };
        var update = function () {
            var me = d.slots[from];
            var off = toContent(d.lastX) - d.x0;
            rt.root.style.transform = 'translate3d(' + off + 'px, -6px, 0) rotate(' + Math.max(-1.2, Math.min(1.2, off / 400)) + 'deg)';
            // the slot follows the mouse, not the column's centre
            var center = toContent(d.lastX);
            var target = 0;
            for (var i = 0; i < d.slots.length; i++) {
                if (i === from) continue;
                if (d.slots[i].left + d.slots[i].width / 2 < center) target++;
            }
            if (target === d.target) return;
            d.target = target;
            for (var j = 0; j < d.slots.length; j++) {
                if (j === from) continue;
                var shift = 0;
                if (from < target && j > from && j <= target) shift = -me.width;
                if (target < from && j >= target && j < from) shift = me.width;
                d.slots[j].rt.root.style.transform = shift ? 'translateX(' + shift + 'px)' : '';
            }
            var slotLeft = target === from ? me.left
                : (target > from ? d.slots[target].left + d.slots[target].width - me.width : d.slots[target].left);
            d.slot.style.left = slotLeft + 'px';
        };
        var loop = function () {
            if (self.drag !== d || !d.started) return;
            var sr = strip.getBoundingClientRect();
            var edge = 90 * z, speed = 0;
            if (d.lastX < sr.left + edge) speed = -Math.ceil((sr.left + edge - d.lastX) / (6 * z));
            else if (d.lastX > sr.right - edge) speed = Math.ceil((d.lastX - (sr.right - edge)) / (6 * z));
            if (speed) {
                strip.style.scrollBehavior = 'auto';
                strip.scrollLeft += speed;
                strip.style.scrollBehavior = '';
            }
            update();
            d.raf = requestAnimationFrame(loop);
        };
        var move = function (e) {
            if (e.pointerId !== d.pid) return;
            d.lastX = e.clientX;
            if (!d.started && Math.abs(e.clientX - d.startX) > 5) start();
        };
        var end = function (e) {
            if (e.pointerId !== d.pid) return;
            document.removeEventListener('pointermove', move, true);
            document.removeEventListener('pointerup', end, true);
            document.removeEventListener('pointercancel', end, true);
            cancelAnimationFrame(d.raf);
            self.drag = null;
            if (!d.started) return;
            try { head.releasePointerCapture(d.pid); } catch (err) { /* ignore */ }
            var cancelled = e.type === 'pointercancel';
            var target = cancelled ? from : d.target;
            var before = rt.root.getBoundingClientRect().left;
            // Others already stand where the new order puts them: drop their
            // offsets without animation, then let the lifted column spring in.
            order.forEach(function (o) { o.root.classList.add('no-anim'); o.root.style.transform = ''; });
            if (target !== from) {
                var moved = self.state.columns.splice(from, 1)[0];
                self.state.columns.splice(target, 0, moved);
                self.save();
                self.applyOrder();
                self.renderNav();
            }
            void strip.offsetWidth;
            var after = rt.root.getBoundingClientRect().left;
            rt.root.style.transform = 'translate3d(' + ((before - after) / z) + 'px, -6px, 0)';
            void rt.root.offsetWidth;
            order.forEach(function (o) { o.root.classList.remove('no-anim'); });
            rt.root.classList.add('is-settling');
            rt.root.classList.remove('is-lifted');
            self.app.classList.remove('is-dragging');
            rt.root.style.transform = '';
            if (d.slot) {
                d.slot.classList.add('is-gone');
                setTimeout(function () { d.slot.remove(); }, 300);
            }
            setTimeout(function () {
                rt.root.classList.remove('is-settling');
                if (target !== from) self.revealColumn(rt.col.id, true);
            }, 480);
        };
        document.addEventListener('pointermove', move, true);
        document.addEventListener('pointerup', end, true);
        document.addEventListener('pointercancel', end, true);
    };

    // ---------------------------------------------------------------- column menu
    /** Closes menus, popovers and (when asked) the side panel. */
    Deck.prototype.closeFloating = function (withPanel) {
        this.closeMenus();
        this.closePops();
        if (withPanel) this.closePanel();
        if (this.hideTip) this.hideTip();
    };

    /** Listens inside a column: a press there closes what floats, Alt+1-9 jumps. */
    Deck.prototype.bindFrame = function (rt) {
        var self = this;
        var doc = this.frameDoc(rt);
        if (!doc || doc.__xdeckBound) return;
        doc.__xdeckBound = true;
        doc.addEventListener('pointerdown', function () { self.closeFloating(true); }, true);
        doc.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') {
                if (document.querySelector('.xd-menu') || self.pop || self.panel) self.closeFloating(true);
                return;
            }
            var m = /^Digit([1-9])$/.exec(ev.code || '');
            if (m && ev.altKey && !ev.ctrlKey && !ev.metaKey) {
                ev.preventDefault();
                self.jumpTo(Number(m[1]) - 1);
                return;
            }
            // X's own "/" focuses a search box the column has no room for: open the deck's search
            var t = ev.target;
            var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
            if (ev.key === '/' && !typing && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
                ev.preventDefault();
                ev.stopPropagation();
                self.openSearchPop();
            }
        }, true);
    };

    Deck.prototype.jumpTo = function (i) {
        var c = this.state.columns[i];
        if (c) this.revealColumn(c.id, true);
    };

    /** Deck shortcuts (not while typing). */
    Deck.prototype.handleKey = function (ev) {
        var t = ev.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
        if (ev.ctrlKey || ev.metaKey) return;
        var m = /^Digit([1-9])$/.exec(ev.code || '');
        if (m) { ev.preventDefault(); this.jumpTo(Number(m[1]) - 1); return; }
        if (ev.altKey) return;
        var k = ev.key;
        var act = {
            n: function (d) { d.openCompose(); },
            a: function (d) { d.togglePanel('add'); },
            '/': function (d) { d.openSearchPop(); },
            r: function (d) { for (var id in d.cols) d.refreshColumn(d.cols[id], true); },
            ',': function (d) { d.togglePanel('settings'); },
            '+': function (d) { d.stepZoom(1); },
            '=': function (d) { d.stepZoom(1); },
            '-': function (d) { d.stepZoom(-1); },
            '0': function (d) { d.state.zoom = 0; d.save(); d.applyZoom(); }
        }[k.length === 1 ? k.toLowerCase() : k];
        if (act) { ev.preventDefault(); act(this); }
    };

    /** Styled tooltips for everything with data-tip. */
    Deck.prototype.bindTips = function () {
        var self = this;
        var tip = el('div', 'xd-tip');
        tip.setAttribute('role', 'tooltip');
        this.app.appendChild(tip);
        var cur = null, timer = null;
        this.hideTip = function () { clearTimeout(timer); cur = null; tip.classList.remove('is-on'); };
        this.app.addEventListener('mouseover', function (ev) {
            var t = ev.target.closest ? ev.target.closest('[data-tip]') : null;
            if (t === cur) return;
            self.hideTip();
            if (!t || self.app.classList.contains('is-dragging') || self.app.classList.contains('is-resizing')) return;
            if (t.classList.contains('is-on')) return;
            cur = t;
            timer = setTimeout(function () {
                if (cur !== t) return;
                while (tip.firstChild) tip.removeChild(tip.firstChild);
                tip.appendChild(el('span', '', t.getAttribute('data-tip')));
                var key = t.getAttribute('data-key');
                if (key) tip.appendChild(el('kbd', '', key));
                var z = self.zoom();
                var r = t.getBoundingClientRect(), ar = self.app.getBoundingClientRect();
                tip.style.left = ((r.right - ar.left) / z + 12) + 'px';
                tip.style.top = ((r.top - ar.top + r.height / 2) / z) + 'px';
                tip.classList.add('is-on');
            }, 260);
        });
        this.app.addEventListener('mouseout', function (ev) {
            if (cur && !(ev.relatedTarget && cur.contains(ev.relatedTarget))) self.hideTip();
        });
        this.app.addEventListener('pointerdown', function () { self.hideTip(); }, true);
    };

    Deck.prototype.closePops = function () {
        var p = this.pop;
        if (!p) return;
        this.pop = null;
        this.syncZoomPop = null;
        p.anchor.classList.remove('is-on');
        p.box.classList.remove('is-open');
        setTimeout(function () { p.box.remove(); }, 200);
    };

    /** Zoom and layout popover next to the rail. */
    Deck.prototype.toggleZoomPop = function (anchor) {
        var self = this;
        var was = this.pop && this.pop.anchor === anchor;
        this.closePops();
        this.closeMenus();
        this.closePanel();
        if (this.hideTip) this.hideTip();
        if (was) return;
        var box = el('div', 'xd-pop');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', 'Zoom and layout');
        var head = el('div', 'xd-pop-head');
        head.appendChild(el('div', 'xd-pop-title', 'Zoom'));
        var val = el('div', 'xd-pop-value');
        head.appendChild(val);
        box.appendChild(head);
        var row = el('div', 'xd-pop-row');
        var minus = iconButton('minus', 'Zoom out');
        var plus = iconButton('plus', 'Zoom in');
        var range = el('input', 'xd-range');
        range.type = 'range';
        range.min = '75'; range.max = '200'; range.step = '5';
        row.appendChild(minus);
        row.appendChild(range);
        row.appendChild(plus);
        box.appendChild(row);
        var chips = el('div', 'xd-pop-chips');
        var auto = el('button', 'xd-chip', 'Auto');
        auto.type = 'button';
        chips.appendChild(auto);
        [100, 125, 150, 175].forEach(function (n) {
            var c = el('button', 'xd-chip', n + '%');
            c.type = 'button';
            c.setAttribute('data-z', String(n));
            c.addEventListener('click', function () { self.state.zoom = n / 100; self.save(); self.applyZoom(); });
            chips.appendChild(c);
        });
        box.appendChild(chips);
        box.appendChild(el('div', 'xd-menu-label', 'Columns on screen'));
        box.appendChild(this.segmented(SCREEN_STEPS, ['Auto', '3', '4', '5', '6', '7', '8'], this.state.perScreen || 0, function (v) {
            self.state.perScreen = v; self.save(); self.applyZoom();
        }));
        minus.addEventListener('click', function () { self.stepZoom(-1); });
        plus.addEventListener('click', function () { self.stepZoom(1); });
        range.addEventListener('input', function () { self.state.zoom = Number(range.value) / 100; self.save(); self.applyZoom(); });
        auto.addEventListener('click', function () { self.state.zoom = 0; self.save(); self.applyZoom(); });
        this.syncZoomPop = function () {
            var pct = Math.round(self.zoom() * 100);
            val.textContent = pct + '%';
            range.value = String(pct);
            auto.classList.toggle('is-on', !self.state.zoom);
            var cs = chips.querySelectorAll('[data-z]');
            for (var i = 0; i < cs.length; i++) cs[i].classList.toggle('is-on', !!self.state.zoom && Number(cs[i].getAttribute('data-z')) === pct);
            // stay next to the button whatever the zoom
            var z = self.zoom();
            var r = anchor.getBoundingClientRect(), ar = self.app.getBoundingClientRect();
            box.style.bottom = Math.max(8, (ar.bottom - r.bottom) / z) + 'px';
        };
        this.app.appendChild(box);
        anchor.classList.add('is-on');
        this.pop = { box: box, anchor: anchor };
        this.syncZoomPop();
        void box.offsetWidth;
        box.classList.add('is-open');
    };

    /**
     * Search next to the rail. X keeps its search box in a sidebar that a
     * column has no room for, so the deck brings its own: Enter opens the
     * latest posts as a Search column, or shows the one already open.
     */
    Deck.prototype.toggleSearchPop = function (anchor) {
        var self = this;
        var was = this.pop && this.pop.anchor === anchor;
        this.closePops();
        this.closeMenus();
        this.closePanel();
        if (this.hideTip) this.hideTip();
        if (was) return;
        var box = el('div', 'xd-pop xd-search-pop');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', 'Search');
        var form = el('form', 'xd-search-form');
        form.setAttribute('role', 'search');
        form.appendChild(icon('search', 'xd-search-ico'));
        var input = el('input', 'xd-input xd-search-input');
        input.type = 'text';
        input.placeholder = 'Search';
        input.setAttribute('aria-label', 'Search X');
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('enterkeyhint', 'search');
        input.spellcheck = false;
        form.appendChild(input);
        box.appendChild(form);
        box.appendChild(el('div', 'xd-search-hint', 'Enter opens the latest posts in a new column. Also: from:user, #tag, "exact words".'));
        var open = this.state.columns.filter(function (c) { return c.type === 'search'; });
        if (open.length) {
            box.appendChild(el('div', 'xd-menu-label', 'Search columns'));
            var list = el('div', 'xd-search-list');
            open.forEach(function (c) {
                var b = el('button', 'xd-search-item');
                b.type = 'button';
                b.appendChild(icon('search'));
                b.appendChild(el('span', '', c.title));
                b.addEventListener('click', function () { self.closePops(); self.revealColumn(c.id, true); });
                list.appendChild(b);
            });
            box.appendChild(list);
        }
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            var q = input.value.trim();
            if (!q) { input.focus(); return; }
            self.closePops();
            self.openSearch(q);
        });
        this.app.appendChild(box);
        var z = this.zoom();
        var r = anchor.getBoundingClientRect(), ar = this.app.getBoundingClientRect();
        box.style.top = Math.max(8, (r.top - ar.top) / z - 8) + 'px';
        anchor.classList.add('is-on');
        this.pop = { box: box, anchor: anchor };
        void box.offsetWidth;
        box.classList.add('is-open');
        input.focus();
    };

    /** Opens the search popover (keeps it open if it is already). */
    Deck.prototype.openSearchPop = function () {
        if (!this.searchBtn) return;
        if (this.pop && this.pop.anchor === this.searchBtn) {
            var i = this.pop.box.querySelector('input');
            if (i) i.focus();
            return;
        }
        this.toggleSearchPop(this.searchBtn);
    };

    /** Shows the Search column for q, adding one if there is none yet. */
    Deck.prototype.openSearch = function (q) {
        var path = columnPath('search', q);
        if (!path) return;
        for (var i = 0; i < this.state.columns.length; i++) {
            var c = this.state.columns[i];
            if (c.type === 'search' && samePlace(c.path, path)) { this.revealColumn(c.id, true); return; }
        }
        this.addColumn('search', q);
    };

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
        m.setAttribute('data-for', rt.col.id);
        var mt = el('div', 'xd-menu-title xd-t-' + rt.col.type);
        mt.appendChild(icon(TYPES[rt.col.type].icon));
        mt.appendChild(el('span', '', rt.col.title));
        m.appendChild(mt);
        m.appendChild(el('div', 'xd-menu-label', 'Width'));
        var wseg = this.segmented(['auto', 's', 'm', 'l', 'xl'], ['Auto', 'S', 'M', 'L', 'XL'], widthKey(rt.col.px), function (v) {
            rt.col.px = v === 'auto' ? 0 : WIDTHS[v];
            self.save(); self.sizeColumn(rt);
        });
        wseg.classList.add('xd-width-seg');
        m.appendChild(wseg);
        m.appendChild(el('div', 'xd-menu-note', 'Or drag the column\'s right edge.'));
        m.appendChild(el('div', 'xd-menu-label', 'Posts per row'));
        var gseg = this.segmented(GRID_STEPS, ['1', '2', '3', '4', '5', '6'], rt.col.grid || 1, function (v) { self.setGrid(rt, v); });
        gseg.classList.add('xd-grid-seg');
        m.appendChild(gseg);
        m.appendChild(el('div', 'xd-menu-label', 'Text size'));
        m.appendChild(this.segmented(SCALE_STEPS, ['85%', '100%', '115%', '130%'], rt.col.scale || 1, function (v) {
            rt.col.scale = v; self.save(); self.applyScale(rt);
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
            b.setAttribute('data-v', String(v));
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
        var lit = this.rail.querySelectorAll('[data-panel].is-on');
        for (var i = 0; i < lit.length; i++) lit[i].classList.remove('is-on');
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
        this.closePops();
        this.closeMenus();
        var btn = this.rail.querySelector('[data-panel="' + kind + '"]');
        if (btn) btn.classList.add('is-on');
        void p.offsetWidth;
        p.classList.add('is-open');
        var first = p.querySelector('button, input');
        if (first) first.focus({ preventScroll: true });
    };

    Deck.prototype.panelShell = function (title) {
        var self = this;
        var p = el('aside', 'xd-panel');
        var h = el('div', 'xd-panel-head');
        var c = iconButton('close', 'Close');
        c.addEventListener('click', function () { self.closePanel(); });
        h.appendChild(c);
        h.appendChild(el('div', 'xd-panel-title', title));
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
            var tx = el('span', 'xd-type-text');
            tx.appendChild(el('span', 'xd-type-label', def.label));
            tx.appendChild(el('span', 'xd-type-desc', def.desc || ''));
            b.appendChild(tx);
            b.appendChild(el('span', 'xd-type-go', def.input ? '' : 'Add'));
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
        p.appendChild(el('div', 'xd-panel-note', 'Drag a column by its header to move it, or by its right edge to resize it.'));
        return p;
    };

    Deck.prototype.buildSettingsPanel = function () {
        var self = this;
        var p = this.panelShell('Settings');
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

        var scr = el('div', 'xd-set');
        scr.appendChild(el('div', 'xd-set-label', 'Columns on screen'));
        scr.appendChild(this.segmented(SCREEN_STEPS, ['Auto', '3', '4', '5', '6', '7', '8'], this.state.perScreen || 0, function (v) {
            self.state.perScreen = v; self.save(); self.applyZoom();
        }));
        scr.appendChild(el('div', 'xd-set-note', 'How many single columns fill the screen. A 2-per-row column counts as two.'));
        p.appendChild(scr);

        var allw = el('div', 'xd-set');
        allw.appendChild(el('div', 'xd-set-label', 'Width of every column'));
        allw.appendChild(this.segmented(['auto', 's', 'm', 'l', 'xl'], ['Auto', 'S', 'M', 'L', 'XL'], null, function (v) {
            self.state.columns.forEach(function (c) {
                c.px = v === 'auto' ? 0 : WIDTHS[v];
                if (self.cols[c.id]) self.sizeColumn(self.cols[c.id]);
            });
            self.save();
        }));
        allw.appendChild(el('div', 'xd-set-note', 'With "Fill the screen" on, every post row is equally wide (a column with 3 per row gets 3 shares). Adding or removing a column shares the width out again. Past ' + FIT_MIN + ' px per row the deck scrolls sideways.'));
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
        var keys = el('div', 'xd-set');
        keys.appendChild(el('div', 'xd-set-label', 'Keyboard'));
        [['N', 'New post'], ['A', 'Add column'], ['R', 'Refresh all columns'], ['1 – 9', 'Jump to a column (Alt+1 – 9 inside one)'],
            ['+ − 0', 'Zoom in, out, automatic'], [',', 'Settings'], ['Esc', 'Close menus and panels']].forEach(function (k) {
            var r = el('div', 'xd-key-row');
            r.appendChild(el('kbd', '', k[0]));
            r.appendChild(el('span', '', k[1]));
            keys.appendChild(r);
        });
        p.appendChild(keys);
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
        // X dark ("Lights out") colours
        ':root { color-scheme: dark; --xd-bg: #000; --xd-raise: #16181c; --xd-field: #202327; --xd-line: #2f3336; --xd-line2: #536471;',
        '  --xd-text: #e7e9ea; --xd-muted: #71767b; --xd-blue: #1d9bf0; --xd-blue-dim: rgba(29, 155, 240, .1); --xd-red: #f4212e;',
        '  --xd-green: #00ba7c; --xd-white: #eff3f4; --xd-white-hover: #d7dbdc; --xd-ink: #0f1419; --xd-hover: rgba(231, 233, 234, .1);',
        '  --xd-row: rgba(231, 233, 234, .03); --xd-shadow: rgba(255, 255, 255, .2) 0 0 15px, rgba(255, 255, 255, .15) 0 0 3px 1px; }',
        'html, body { margin: 0; height: 100%; background: var(--xd-bg); color: var(--xd-text); overflow: hidden;',
        '  font: 15px/20px TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
        '  -webkit-font-smoothing: antialiased; }',
        '* { box-sizing: border-box; }',
        'button { font: inherit; color: inherit; }',
        '.xd-ico { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex: none; }',
        '.xd-app { position: fixed; inset: 0; display: flex; height: calc(100vh / var(--xd-zoom, 1)); width: calc(100vw / var(--xd-zoom, 1)); background: var(--xd-bg); }',
        // icon buttons: X circles
        '.xd-ibtn { position: relative; width: 34px; height: 34px; display: grid; place-items: center; border: 0; border-radius: 9999px;',
        '  background: transparent; color: var(--xd-text); cursor: pointer; text-decoration: none; transition: background-color .2s, color .2s; }',
        '.xd-ibtn:hover { background: var(--xd-hover); }',
        '.xd-ibtn:focus-visible, .xd-cta:focus-visible, .xd-type:focus-visible, .xd-seg-btn:focus-visible, .xd-chip:focus-visible,',
        '.xd-menu-btn:focus-visible { outline: 2px solid var(--xd-blue); outline-offset: 1px; }',
        // rail: X's compact left navigation
        '.xd-rail { flex: none; width: 72px; display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 8px 0 12px;',
        '  border-right: 1px solid var(--xd-line); background: var(--xd-bg); z-index: 3; min-height: 0; }',
        '.xd-logo { width: 52px; height: 52px; display: grid; place-items: center; border-radius: 9999px; color: var(--xd-text); }',
        '.xd-logo .xd-ico { width: 28px; height: 28px; fill: currentColor; stroke: none; }',
        '.xd-rail .xd-ibtn { width: 52px; height: 52px; }',
        '.xd-rail .xd-ibtn .xd-ico { width: 26px; height: 26px; }',
        '.xd-rail .xd-ibtn.is-on .xd-ico { stroke-width: 2.6; }',
        '.xd-rail .xd-rail-primary { margin: 6px 0 2px; color: var(--xd-ink); background: var(--xd-white); box-shadow: rgba(0, 0, 0, .08) 0 8px 28px; }',
        '.xd-rail .xd-rail-primary:hover { background: var(--xd-white-hover); }',
        '.xd-rail .xd-rail-primary .xd-ico { width: 24px; height: 24px; stroke-width: 2; }',
        '.xd-rail .xd-rail-add.is-on .xd-ico { transform: rotate(45deg); }',
        '.xd-rail .xd-rail-add .xd-ico { transition: transform .2s ease; }',
        '.xd-rail-cols { width: 100%; flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column; align-items: center; gap: 4px;',
        '  margin-top: 4px; padding: 8px 0 4px; border-top: 1px solid var(--xd-line); overflow-y: auto; overflow-x: hidden; scrollbar-width: none; }',
        '.xd-rail .xd-rail-col { flex: none; color: var(--xd-text); }',
        '.xd-rail .xd-rail-col.is-visible .xd-ico { stroke-width: 2.6; }',
        '.xd-rail-col::after { content: ""; position: absolute; top: 9px; right: 9px; width: 7px; height: 7px; border-radius: 50%;',
        '  background: var(--xd-blue); transform: scale(0); transition: transform .2s ease; }',
        '.xd-rail-col.is-visible::after { transform: scale(1); }',
        '.xd-rail-num { display: none; }',
        '.xd-rail-space { flex: 1 1 0; min-height: 6px; }',
        '.xd-rail-foot { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 4px; padding-top: 8px; border-top: 1px solid var(--xd-line); }',
        '.xd-rail .xd-zoom-chip { height: 40px; display: flex; align-items: center; justify-content: center; gap: 0;',
        '  font-size: 14px; font-weight: 700; color: var(--xd-text); font-variant-numeric: tabular-nums; }',
        '.xd-zoom-pct { font-size: 11px; color: var(--xd-muted); margin-left: 1px; }',
        // X tooltip
        '.xd-tip { position: absolute; z-index: 30; display: flex; align-items: center; gap: 6px; padding: 3px 6px; border-radius: 4px;',
        '  pointer-events: none; white-space: nowrap; font-size: 12px; line-height: 16px; color: #fff; background: rgba(91, 112, 131, .9);',
        '  opacity: 0; transform: translateY(-50%); transition: opacity .1s ease; }',
        '.xd-tip.is-on { opacity: 1; }',
        '.xd-tip kbd { font: inherit; padding: 0 4px; border-radius: 3px; color: #fff; background: rgba(0, 0, 0, .35); }',
        '.xd-key-row kbd { font-family: inherit; font-weight: 700; font-size: 13px; line-height: 1; padding: 5px 8px; border-radius: 4px; color: var(--xd-text); background: var(--xd-field); }',
        // X dropdown surfaces: menu and popover
        '.xd-menu, .xd-pop { background: var(--xd-bg); border-radius: 16px; box-shadow: var(--xd-shadow); }',
        '.xd-pop { position: absolute; left: 80px; z-index: 6; width: 340px; padding: 16px 0 12px;',
        '  transform-origin: bottom left; opacity: 0; transform: scale(.96); transition: opacity .15s ease, transform .15s ease; }',
        '.xd-pop.is-open { opacity: 1; transform: none; }',
        '.xd-pop > * { margin-left: 16px; margin-right: 16px; }',
        // search popover (X's search pill)
        '.xd-search-pop { width: 380px; padding: 12px 0 8px; transform-origin: top left; }',
        '.xd-search-form { position: relative; display: flex; }',
        '.xd-search-ico { position: absolute; left: 16px; top: 50%; width: 18px; height: 18px; margin-top: -9px; color: var(--xd-muted); pointer-events: none; }',
        '.xd-search-form:focus-within .xd-search-ico { color: var(--xd-blue); }',
        '.xd-search-form .xd-search-input { padding-left: 46px; font-size: 15px; }',
        '.xd-search-hint { margin-top: 10px; margin-bottom: 12px; font-size: 13px; line-height: 16px; color: var(--xd-muted); }',
        '.xd-pop > .xd-search-list { margin-left: 0; margin-right: 0; display: flex; flex-direction: column; }',
        '.xd-search-item { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 0 16px; border: 0; background: transparent;',
        '  color: var(--xd-text); font: inherit; font-size: 15px; font-weight: 700; text-align: left; cursor: pointer; }',
        '.xd-search-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.xd-search-item .xd-ico { width: 18px; height: 18px; color: var(--xd-muted); }',
        '.xd-search-item:hover, .xd-search-item:focus-visible { background: var(--xd-hover); outline: none; }',
        '.xd-pop-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 10px; }',
        '.xd-pop-title { font-size: 20px; line-height: 24px; font-weight: 800; }',
        '.xd-pop-value { font-size: 15px; font-weight: 700; color: var(--xd-blue); font-variant-numeric: tabular-nums; }',
        '.xd-pop-row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }',
        '.xd-pop-row .xd-range { flex: 1; min-width: 0; }',
        '.xd-pop .xd-pop-row .xd-ibtn { flex: none; width: 34px; height: 34px; }',
        '.xd-pop .xd-ibtn .xd-ico { width: 18px; height: 18px; }',
        '.xd-pop-chips { display: flex; gap: 6px; margin-bottom: 16px; }',
        // X chips (Explore tabs / choice pills): white when chosen
        '.xd-chip, .xd-seg-btn { height: 32px; padding: 0 12px; border-radius: 9999px; border: 1px solid var(--xd-line2); background: transparent;',
        '  color: var(--xd-text); font-weight: 700; font-size: 14px; cursor: pointer; white-space: nowrap; transition: background-color .2s, color .2s, border-color .2s; }',
        '.xd-chip { flex: 1; padding: 0 6px; }',
        '.xd-chip:hover, .xd-seg-btn:hover { background: var(--xd-hover); }',
        '.xd-chip.is-on, .xd-seg-btn.is-on { color: var(--xd-ink); background: var(--xd-white); border-color: var(--xd-white); }',
        '.xd-seg { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }',
        '.xd-seg-btn { flex: 1 0 auto; min-width: 36px; padding: 0 10px; }',
        // column menu
        '.xd-menu { position: absolute; right: 8px; top: 48px; width: 300px; padding: 12px 0 0; z-index: 5; cursor: default; overflow: hidden;',
        '  transform-origin: top right; animation: xd-menu-in .15s ease; }',
        '@keyframes xd-menu-in { from { opacity: 0; transform: scale(.96); } to { opacity: 1; transform: none; } }',
        '.xd-menu > .xd-menu-title, .xd-menu > .xd-menu-label, .xd-menu > .xd-seg, .xd-menu > .xd-menu-note { margin-left: 16px; margin-right: 16px; }',
        '.xd-menu-title { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; font-size: 17px; line-height: 20px; font-weight: 800; }',
        '.xd-menu-title .xd-ico { width: 20px; height: 20px; }',
        '.xd-menu-label { font-size: 15px; font-weight: 700; color: var(--xd-text); margin-bottom: 8px; }',
        '.xd-menu-note { margin-top: -8px; margin-bottom: 14px; font-size: 13px; line-height: 16px; color: var(--xd-muted); }',
        '.xd-menu-row { display: flex; flex-direction: column; border-top: 1px solid var(--xd-line); }',
        '.xd-menu-btn { display: flex; align-items: center; gap: 12px; height: 52px; padding: 0 16px; border: 0; background: transparent;',
        '  color: var(--xd-text); font-weight: 700; font-size: 15px; cursor: pointer; text-decoration: none; text-align: left; transition: background-color .2s; }',
        '.xd-menu-btn .xd-ico { width: 20px; height: 20px; }',
        '.xd-menu-btn:hover { background: var(--xd-row); }',
        '.xd-menu-btn.is-danger { color: var(--xd-red); }',
        '.xd-menu-btn.is-armed { background: rgba(244, 33, 46, .1); }',
        // strip & columns
        '.xd-strip { position: relative; flex: 1; min-width: 0; display: flex; overflow-x: auto; overflow-y: hidden; scroll-behavior: smooth;',
        '  scrollbar-width: thin; scrollbar-color: #3e4144 transparent; }',
        '.xd-col { position: relative; flex: 0 0 var(--xd-w, 400px); width: var(--xd-w, 400px); display: flex; flex-direction: column;',
        '  border-right: 1px solid var(--xd-line); background: var(--xd-bg); min-height: 0;',
        '  transition: flex-basis .3s cubic-bezier(.2, .8, .2, 1), width .3s cubic-bezier(.2, .8, .2, 1), opacity .3s ease, transform .35s cubic-bezier(.2, .8, .2, 1); }',
        // Fill the screen: columns grow into free space and all shrink together when there is
        // too little, down to a floor per post row; below that the deck scrolls sideways.
        // Auto columns start from 0 and grow by their post rows, so every post row gets the same width.
        '.xd-app.is-fit .xd-col { flex: var(--xd-span, 1) 1 0px; min-width: min(var(--xd-w, 400px), calc(var(--xd-span, 1) * ' + FIT_MIN + 'px)); }',
        '.xd-app.is-fit .xd-col.is-sized { flex: 0 1 var(--xd-w, 400px); }',
        '.xd-strip { scroll-snap-type: x proximity; }',
        '.xd-col { scroll-snap-align: start; }',
        '.xd-app.is-dragging .xd-strip, .xd-app.is-resizing .xd-strip { scroll-snap-type: none; }',
        '.xd-col.is-entering { opacity: 0; transform: translateY(12px); }',
        '.xd-col.is-leaving { opacity: 0; transform: scale(.97); flex-basis: 0 !important; width: 0; min-width: 0; overflow: hidden; border: 0; }',
        // header: X's sticky page header
        '.xd-col-head { position: relative; flex: none; height: 53px; display: flex; align-items: center; gap: 4px; padding: 0 8px 0 6px;',
        '  border-bottom: 1px solid var(--xd-line); background: rgba(0, 0, 0, .65); backdrop-filter: blur(12px); cursor: grab; user-select: none; z-index: 2; }',
        '.xd-col-head:active { cursor: grabbing; }',
        '.xd-grip { width: 12px; display: grid; place-items: center; color: var(--xd-muted); opacity: 0; transition: opacity .2s; }',
        '.xd-grip .xd-ico { width: 16px; height: 16px; stroke-width: 2.6; }',
        '.xd-col-head:hover .xd-grip { opacity: 1; }',
        '.xd-back { display: none; }',
        '.xd-col.is-away .xd-back { display: grid; }',
        '.xd-col-icon { position: relative; width: 34px; height: 34px; flex: none; display: grid; place-items: center; color: var(--xd-text); }',
        '.xd-col-icon .xd-ico { width: 22px; height: 22px; }',
        '.xd-live { position: absolute; right: 3px; top: 4px; width: 8px; height: 8px; border-radius: 50%; background: var(--xd-blue);',
        '  border: 1.5px solid #000; display: none; }',
        '.xd-col.is-live .xd-live { display: block; }',
        '.xd-col-titles { flex: 1; min-width: 0; padding-left: 4px; }',
        '.xd-col-titlerow { display: flex; align-items: center; gap: 8px; min-width: 0; }',
        '.xd-col-title { font-weight: 800; font-size: 20px; line-height: 24px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
        '.xd-col-sub { font-size: 13px; line-height: 16px; color: var(--xd-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
        '.xd-col-sub:empty { display: none; }',
        // X's "Follows you" tag
        '.xd-span { flex: none; padding: 0 4px; border-radius: 4px; font-size: 12px; line-height: 16px; font-weight: 400;',
        '  color: var(--xd-muted); background: var(--xd-field); font-variant-numeric: tabular-nums; }',
        '.xd-span:empty { display: none; }',
        '.xd-span.is-bump { animation: xd-bump .35s ease; }',
        '@keyframes xd-bump { 0% { transform: scale(.7); } 60% { transform: scale(1.15); } 100% { transform: none; } }',
        '.xd-col-acts { display: flex; gap: 0; }',
        '.xd-col-acts .xd-ibtn { color: var(--xd-text); }',
        '.xd-col-acts .xd-ico { width: 20px; height: 20px; }',
        '.xd-more.is-on { background: var(--xd-hover); }',
        // + / - : more posts per row, blue like X's action hovers
        '.xd-sub { flex: none; display: flex; align-items: center; gap: 0; }',
        '.xd-sub .xd-ibtn { color: var(--xd-text); }',
        '.xd-sub .xd-ibtn:hover { color: var(--xd-blue); background: var(--xd-blue-dim); }',
        '.xd-sub .xd-ibtn .xd-ico { width: 20px; height: 20px; }',
        '.xd-sub .xd-ibtn:disabled { opacity: .35; cursor: default; background: transparent; color: var(--xd-muted); }',
        '.xd-sub .xd-sub-minus.is-hidden { display: none; }',
        '.xd-ibtn.is-spinning .xd-ico { animation: xd-spin .7s cubic-bezier(.4, 0, .2, 1); }',
        '@keyframes xd-spin { to { transform: rotate(360deg); } }',
        '.xd-col.is-flash .xd-col-head { animation: xd-flash 1s ease; }',
        '@keyframes xd-flash { 0% { background: rgba(29, 155, 240, .2); } 100% { background: rgba(0, 0, 0, .65); } }',
        '.xd-col-body { position: relative; flex: 1; min-height: 0; }',
        '.xd-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #000; opacity: 0; transition: opacity .3s ease; }',
        '.xd-col.is-loaded .xd-frame { opacity: 1; }',
        // loading: X's blue spinner over a quiet skeleton
        '.xd-skel { position: absolute; inset: 0; padding: 12px 16px; pointer-events: none; transition: opacity .3s ease; }',
        '.xd-col.is-loaded .xd-skel { opacity: 0; }',
        '.xd-skel-row { display: flex; gap: 12px; padding-bottom: 14px; margin-bottom: 14px; border-bottom: 1px solid var(--xd-line); }',
        '.xd-skel-av { width: 40px; height: 40px; border-radius: 50%; flex: none; }',
        '.xd-skel-lines { flex: 1; display: flex; flex-direction: column; gap: 8px; padding-top: 2px; }',
        '.xd-skel-l1 { height: 12px; width: 40%; } .xd-skel-l2 { height: 12px; width: 92%; } .xd-skel-l3 { height: 12px; width: 70%; }',
        '.xd-skel-av, .xd-skel-l1, .xd-skel-l2, .xd-skel-l3 { border-radius: 4px; background: var(--xd-raise); animation: xd-breathe 1.6s ease-in-out infinite; }',
        '@keyframes xd-breathe { 50% { opacity: .5; } }',
        // resize & drag, in X blue
        '.xd-resize { position: absolute; top: 0; bottom: 0; right: -6px; width: 12px; z-index: 7; cursor: col-resize; touch-action: none; }',
        '.xd-col.is-last .xd-resize { right: 0; width: 8px; }',
        '.xd-col.is-last .xd-resize-bar { left: auto; right: 0; }',
        '.xd-resize-bar { position: absolute; top: 0; bottom: 0; left: 5px; width: 2px; opacity: 0; background: var(--xd-blue); transition: opacity .2s; }',
        '.xd-resize:hover .xd-resize-bar, .xd-col.is-resizing .xd-resize-bar { opacity: 1; }',
        '.xd-app.is-dragging .xd-resize { display: none; }',
        '.xd-app.is-resizing .xd-frame, .xd-app.is-dragging .xd-frame { pointer-events: none; }',
        '.xd-app.is-resizing, .xd-app.is-resizing * { cursor: col-resize !important; user-select: none; }',
        '.xd-size-tip { position: absolute; top: 64px; right: 12px; z-index: 8; padding: 4px 10px; border-radius: 9999px; pointer-events: none;',
        '  font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums; color: #fff; background: var(--xd-blue);',
        '  opacity: 0; transition: opacity .15s ease; }',
        '.xd-col.is-resizing .xd-size-tip { opacity: 1; }',
        '.xd-app.is-dragging, .xd-app.is-dragging * { cursor: grabbing !important; user-select: none; }',
        '.xd-app.is-dragging .xd-col:not(.is-lifted) { opacity: .5; transition: transform .3s cubic-bezier(.2, .9, .3, 1), opacity .2s ease; }',
        '.xd-col.is-lifted { z-index: 6; opacity: 1; border-radius: 16px; overflow: hidden; box-shadow: var(--xd-shadow), 0 0 0 1px var(--xd-blue);',
        '  transition: box-shadow .2s ease, opacity .2s ease; }',
        '.xd-col.is-lifted .xd-col-head { background: rgba(29, 155, 240, .12); }',
        '.xd-col.is-settling { z-index: 6; transition: transform .42s cubic-bezier(.2, 1.2, .35, 1), box-shadow .3s ease !important; }',
        '.xd-col.no-anim { transition: none !important; }',
        '.xd-slot { position: absolute; top: 8px; bottom: 8px; border-radius: 16px; pointer-events: none; z-index: 0;',
        '  border: 2px dashed rgba(29, 155, 240, .5); background: rgba(29, 155, 240, .05); transition: left .3s cubic-bezier(.2, .9, .3, 1), opacity .2s ease; }',
        '.xd-slot.is-gone { opacity: 0; }',
        // side sheets: Add column and Settings
        '.xd-panel { position: absolute; left: 72px; top: 0; bottom: 0; width: 400px; z-index: 4; padding: 0 0 16px; overflow-y: auto;',
        '  background: var(--xd-bg); border-right: 1px solid var(--xd-line); box-shadow: var(--xd-shadow);',
        '  transform: translateX(-16px); opacity: 0; pointer-events: none; transition: transform .2s ease, opacity .2s ease; scrollbar-width: thin; }',
        '.xd-panel.is-open { transform: none; opacity: 1; pointer-events: auto; }',
        '.xd-panel-head { position: sticky; top: 0; z-index: 1; height: 53px; display: flex; align-items: center; gap: 24px; padding: 0 16px 0 8px;',
        '  background: rgba(0, 0, 0, .65); backdrop-filter: blur(12px); }',
        '.xd-panel-title { font-size: 20px; line-height: 24px; font-weight: 800; }',
        '.xd-panel-note { margin: 16px; color: var(--xd-muted); font-size: 13px; line-height: 16px; }',
        '.xd-types { display: flex; flex-direction: column; border-top: 1px solid var(--xd-line); }',
        '.xd-type { display: flex; align-items: center; gap: 14px; width: 100%; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--xd-line);',
        '  background: transparent; color: var(--xd-text); text-align: left; cursor: pointer; transition: background-color .2s; }',
        '.xd-type:hover { background: var(--xd-row); }',
        '.xd-type.is-picked { background: var(--xd-blue-dim); box-shadow: inset 3px 0 0 var(--xd-blue); }',
        '.xd-type.is-added { animation: xd-added .6s ease; }',
        '@keyframes xd-added { 0% { background: rgba(0, 186, 124, .18); } 100% { background: transparent; } }',
        '.xd-type-icon { width: 40px; height: 40px; flex: none; display: grid; place-items: center; border-radius: 9999px; background: var(--xd-field); }',
        '.xd-type-icon .xd-ico { width: 20px; height: 20px; }',
        '.xd-type-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }',
        '.xd-type-label { font-size: 15px; line-height: 20px; font-weight: 700; }',
        '.xd-type-desc { font-size: 13px; line-height: 16px; color: var(--xd-muted); }',
        '.xd-type-go { flex: none; padding: 0 14px; height: 32px; line-height: 32px; border-radius: 9999px; font-size: 14px; font-weight: 700;',
        '  color: var(--xd-ink); background: var(--xd-white); opacity: 0; transition: opacity .2s; }',
        '.xd-type-go:empty { display: none; }',
        '.xd-type:hover .xd-type-go { opacity: 1; }',
        '.xd-form { display: none; flex-wrap: wrap; gap: 10px; padding: 16px; border-bottom: 1px solid var(--xd-line); }',
        '.xd-form.is-open { display: flex; }',
        '.xd-form.is-shake { animation: xd-shake .4s ease; }',
        '@keyframes xd-shake { 20%, 60% { transform: translateX(-4px); } 40%, 80% { transform: translateX(4px); } }',
        // X text field
        '.xd-input { flex: 1; min-width: 0; height: 44px; padding: 0 16px; border-radius: 9999px; border: 1px solid transparent; background: var(--xd-field);',
        '  color: var(--xd-text); font: inherit; outline: none; transition: border-color .2s, background-color .2s; }',
        '.xd-input::placeholder { color: var(--xd-muted); }',
        '.xd-input:focus { background: var(--xd-bg); border-color: var(--xd-blue); }',
        '.xd-hint { width: 100%; color: var(--xd-red); font-size: 13px; }',
        '.xd-hint:empty { display: none; }',
        // X primary button: white pill
        '.xd-cta { height: 44px; padding: 0 22px; border: 0; border-radius: 9999px; background: var(--xd-white); color: var(--xd-ink);',
        '  font-weight: 700; font-size: 15px; cursor: pointer; transition: background-color .2s; }',
        '.xd-cta:hover { background: var(--xd-white-hover); }',
        '.xd-set { display: block; padding: 16px; border-bottom: 1px solid var(--xd-line); }',
        '.xd-set-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 12px; }',
        '.xd-set-label { font-size: 15px; font-weight: 700; }',
        '.xd-set-value { color: var(--xd-blue); font-weight: 700; font-variant-numeric: tabular-nums; flex: 1; }',
        '.xd-set-note { color: var(--xd-muted); font-size: 13px; line-height: 16px; margin-top: 6px; }',
        '.xd-set > .xd-seg { margin: 12px 0 0; }',
        '.xd-link { border: 0; background: transparent; color: var(--xd-blue); font-weight: 700; cursor: pointer; padding: 0; }',
        '.xd-link:hover { text-decoration: underline; }',
        '.xd-range { width: 100%; accent-color: var(--xd-blue); }',
        // X checkbox
        '.xd-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; }',
        '.xd-switch-row:hover { background: var(--xd-row); }',
        '.xd-switch { appearance: none; flex: none; position: relative; width: 20px; height: 20px; margin: 0; border-radius: 4px;',
        '  border: 2px solid var(--xd-line2); background: transparent; cursor: pointer; transition: background-color .15s, border-color .15s; }',
        '.xd-switch:checked { background: var(--xd-blue); border-color: var(--xd-blue); }',
        '.xd-switch::after { content: ""; position: absolute; left: 4.5px; top: 0.5px; width: 5px; height: 10px; border: solid #fff;',
        '  border-width: 0 2px 2px 0; transform: rotate(45deg) scale(0); transition: transform .15s ease; }',
        '.xd-switch:checked::after { transform: rotate(45deg) scale(1); }',
        '.xd-reset { margin: 16px; width: calc(100% - 32px); justify-content: center; height: 44px; border: 1px solid #67070f; border-radius: 9999px; }',
        '.xd-reset:hover, .xd-reset.is-armed { background: rgba(244, 33, 46, .1); }',
        '.xd-key-row { display: flex; align-items: center; gap: 12px; padding: 6px 0; font-size: 15px; }',
        '.xd-key-row kbd { min-width: 52px; text-align: center; }',
        // empty state: X's empty timeline
        '.xd-empty { position: absolute; left: 72px; right: 0; top: 0; bottom: 0; display: none; flex-direction: column; align-items: flex-start;',
        '  justify-content: center; gap: 8px; padding: 0 calc(50% - 220px); }',
        '.xd-empty.is-visible { display: flex; }',
        '.xd-empty-title { font-size: 31px; line-height: 36px; font-weight: 800; }',
        '.xd-empty-sub { color: var(--xd-muted); margin-bottom: 20px; }',
        '.xd-empty .xd-cta { height: 52px; padding: 0 32px; font-size: 17px; }',
        // compose: X's modal backdrop
        '.xd-shade { position: absolute; inset: 0; z-index: 6; display: grid; place-items: center; background: rgba(91, 112, 131, .4);',
        '  opacity: 0; transition: opacity .2s ease; }',
        '.xd-shade.is-open { opacity: 1; }',
        '.xd-compose { position: relative; width: 640px; height: min(760px, 88vh); transform: translateY(10px); transition: transform .2s ease; }',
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
