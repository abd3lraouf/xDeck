'use strict';
// Model tests for xDeck: URL building, validation, stored-state cleanup.
const test = require('node:test');
const assert = require('node:assert/strict');
const X = require('../xDeck.user.js');

test('fixed column types map to their X pages', () => {
    assert.equal(X.columnPath('home'), '/home');
    assert.equal(X.columnPath('following'), '/home');
    assert.equal(X.TYPES.following.tab, 1);
    assert.equal(X.columnPath('notifications'), '/notifications');
    assert.equal(X.columnPath('mentions'), '/notifications/mentions');
    assert.equal(X.columnPath('bookmarks'), '/i/bookmarks');
    assert.equal(X.columnPath('nope'), null);
});

test('search encodes the query and asks for the latest posts', () => {
    assert.equal(X.columnPath('search', ' #AI from:minchoi '), '/search?q=%23AI%20from%3Aminchoi&src=typed_query&f=live');
    assert.equal(X.columnPath('search', '   '), null);
});

test('profile accepts @handle, bare handle and profile links only', () => {
    assert.equal(X.columnPath('profile', '@minchoi'), '/minchoi');
    assert.equal(X.columnPath('profile', 'https://x.com/minchoi/status/1'), '/minchoi');
    assert.equal(X.columnPath('profile', 'bad handle'), null);
    assert.equal(X.columnPath('profile', 'waytoolonghandle_123'), null);
    assert.equal(X.columnTitle('profile', 'minchoi'), '@minchoi');
});

test('list accepts an ID or a list link', () => {
    assert.equal(X.columnPath('list', '1234567890'), '/i/lists/1234567890');
    assert.equal(X.columnPath('list', 'https://x.com/i/lists/987/members'), '/i/lists/987');
    assert.equal(X.columnPath('list', 'abc'), null);
});

test('custom pages must stay on x.com and never open the deck inside itself', () => {
    assert.equal(X.columnPath('custom', 'https://x.com/i/communities/42'), '/i/communities/42');
    assert.equal(X.columnPath('custom', 'twitter.com/elonmusk/media'), '/elonmusk/media');
    assert.equal(X.columnPath('custom', '/explore/tabs/news'), '/explore/tabs/news');
    assert.equal(X.columnPath('custom', 'https://evil.example/x.com'), null);
    assert.equal(X.columnPath('custom', 'javascript:alert(1)'), null);
    assert.equal(X.columnPath('custom', '//evil.example/a'), null);
    assert.equal(X.columnPath('custom', '/i/xdeck'), null);
    assert.equal(X.columnPath('custom', 'https://x.com/i/xdeck/'), null);
});

test('samePlace ignores X\'s extra query parts but not a different search', () => {
    assert.equal(X.samePlace('/search?q=a%20b&src=typed_query&f=live', '/search?q=a+b&f=live'), true);
    assert.equal(X.samePlace('/search?q=a', '/search?q=b'), false);
    assert.equal(X.samePlace('/home', '/home/'), true);
    assert.equal(X.samePlace('/home', '/minchoi'), false);
});

test('stored state is cleaned: bad columns dropped, values clamped, ids unique', () => {
    const s = X.normalizeState({ zoom: 9, fit: false, columns: [
        { id: 'a1', type: 'home', width: 'xl', refresh: 60 },
        { id: 'a1', type: 'search', value: 'cats', width: 'huge', refresh: 7 },
        { type: 'custom', value: 'https://evil.example/' },
        { type: 'nope' },
        null
    ] });
    assert.equal(s.zoom, 0);
    assert.equal(s.fit, false);
    assert.equal(s.columns.length, 2);
    assert.equal(s.columns[0].width, 'xl');
    assert.equal(s.columns[0].refresh, 60);
    assert.equal(s.columns[1].width, 'm');
    assert.equal(s.columns[1].refresh, 0);
    assert.notEqual(s.columns[0].id, s.columns[1].id);
    assert.equal(s.columns[1].path, '/search?q=cats&src=typed_query&f=live');
});

test('missing or broken state gives the default four columns', () => {
    for (const raw of [null, 'x', {}, { columns: 'no' }]) {
        const s = X.normalizeState(raw);
        assert.deepEqual(s.columns.map(c => c.type), ['home', 'following', 'notifications', 'bookmarks']);
    }
});

test('the deck opens on x.com and /home unless turned off or Classic X was chosen in the tab', () => {
    assert.equal(X.shouldOpenDeck('/i/xdeck', false, true), true);
    assert.equal(X.shouldOpenDeck('/', true, false), true);
    assert.equal(X.shouldOpenDeck('/home', true, false), true);
    assert.equal(X.shouldOpenDeck('/home/', true, false), true);
    assert.equal(X.shouldOpenDeck('/home', false, false), false);
    assert.equal(X.shouldOpenDeck('/home', true, true), false);
    assert.equal(X.shouldOpenDeck('/minchoi/status/1', true, false), false);
    assert.equal(X.shouldOpenDeck('/notifications', true, false), false);
    assert.equal(X.normalizeState({ columns: [], takeover: false }).takeover, false);
    assert.equal(X.normalizeState(null).takeover, true);
});

test('For you defaults to two posts per row; others to one; bad values fall back', () => {
    assert.equal(X.makeColumn('home').grid, 2);
    assert.equal(X.makeColumn('following').grid, 2);
    assert.equal(X.makeColumn('notifications').grid, 1);
    const s = X.normalizeState({ columns: [{ type: 'home' }, { type: 'home', grid: 3 }, { type: 'notifications', grid: 9 }] });
    assert.deepEqual(s.columns.map(c => c.grid), [2, 3, 1]);
});

test('masonry: each post goes to the shorter half and reports how far the shorter half moved', () => {
    let st = [0, 0];
    const tops = [], reports = [], cols = [];
    for (const h of [300, 500, 200, 400, 100]) {
        const s = X.masonryStep(st, h);
        tops.push(s.top); reports.push(s.report); cols.push(s.col); st = s.bottoms;
    }
    assert.deepEqual(cols, [0, 1, 0, 0, 1]);
    assert.deepEqual(tops, [0, 0, 300, 500, 500]);
    // X's position of post i is the sum of earlier reports: it must equal the masonry top
    // (the first post reports 1 px because the min did not move: X ignores 0 px)
    let sum = 0;
    for (let i = 0; i < tops.length; i++) { assert.ok(Math.abs(sum - tops[i]) <= i, 'post ' + i); sum += reports[i]; }
    assert.ok(reports.every(r => r >= 1));
});

test('new settings are kept or fall back: scale, columns on screen', () => {
    const s = X.normalizeState({ perScreen: 5, columns: [{ type: 'home', scale: 1.15 }, { type: 'home', scale: 7 }] });
    assert.equal(s.perScreen, 5);
    assert.deepEqual(s.columns.map(c => c.scale), [1.15, 1]);
    assert.equal(X.normalizeState({ perScreen: 42, columns: [] }).perScreen, 0);
});

test('resizing: mouse distance is divided by the zoom and shared by the sub-columns', () => {
    assert.equal(X.resizeWidth(400, 150, 1.5, 1), 500);
    assert.equal(X.resizeWidth(800, 300, 1.5, 2), 500);
    assert.equal(X.resizeWidth(400, -900, 1.5, 1), 260);
    assert.equal(X.resizeWidth(400, 9000, 1, 1), 1600);
});

test('width buttons and stored widths', () => {
    assert.equal(X.widthKey(0), 'auto');
    assert.equal(X.widthKey(480), 'l');
    assert.equal(X.widthKey(517), null);
    assert.equal(X.cleanWidth('517.4'), 517);
    assert.equal(X.cleanWidth(5), 0);
    assert.equal(X.cleanWidth('x'), 0);
    const s = X.normalizeState({ columns: [{ type: 'home', px: 700 }, { type: 'following' }] });
    assert.deepEqual(s.columns.map(c => c.px), [700, 0]);
});

test('older decks: Following takes the For you layout once, later choices stay', () => {
    const old = X.normalizeState({ columns: [{ type: 'home', grid: 4 }, { type: 'following', grid: 1 }, { type: 'notifications', grid: 1 }] });
    assert.deepEqual(old.columns.map(c => c.grid), [4, 4, 1]);
    assert.equal(old.layout, 2);
    const later = X.normalizeState({ layout: 2, columns: [{ type: 'home', grid: 4 }, { type: 'following', grid: 1 }] });
    assert.deepEqual(later.columns.map(c => c.grid), [4, 1]);
    const noHome = X.normalizeState({ columns: [{ type: 'following', grid: 1 }] });
    assert.deepEqual(noHome.columns.map(c => c.grid), [2]);
});

test('auto zoom: 150% on 4K at 100% scaling, 100% when Windows already scales', () => {
    assert.equal(X.autoZoom(3840, 1), 1.5);
    assert.equal(X.autoZoom(2560, 1.5), 1);
    assert.equal(X.autoZoom(2560, 1), 1.25);
    assert.equal(X.autoZoom(1920, 1), 1);
});
