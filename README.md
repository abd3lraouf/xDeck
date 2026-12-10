# xDeck – multi-column X dashboard

A TweetDeck-style dashboard for X as a Tampermonkey userscript. Open **x.com** as usual and see timelines, notifications, searches, lists and profiles side by side. It is built for wide and 4K screens.

## Features

- **Columns:** For you, Following, Notifications, Mentions, Search (latest posts), List, Profile, Bookmarks, Explore, Messages, Grok, or any x.com page.
- **Real X in every column.** Each column is a normal x.com page, so replying, liking, reposting, media, videos and threads all work as on X. The deck hides X's own bottom bar, left icon bar and logo row inside columns.
- **4K-ready:**
  - Auto zoom picks 150% on a 4K screen at 100% Windows scaling.
  - A zoom slider runs from 75% to 200%, and the rail has − / + buttons (10% a step); click the percentage to go back to automatic.
  - "Fill the screen" shares the full width out evenly: every post row is equally wide, so a column with 3 per row gets 3 shares. Adding or removing a column shares it out again (widths you dragged go back to automatic). A post row gets no narrower than 320 px (960 px for a column with 3 per row); past that the deck scrolls sideways.
  - **Columns on screen** (Settings): pick 3 to 8 and that many single columns fill the screen exactly; scroll sideways for the rest. A 2-per-row column counts as two.
  - **Text size** per column (column menu): 85%, 100%, 115% or 130%.
  - Each column can be S, M, L or XL.
- **Looks like X:** X's own font, dark colours, menus, tooltips, checkboxes and white pill buttons; the rail looks like X's compact navigation.
- **+ / − in each column header** adds or removes one column inside it (one more or one fewer post per row).
- **Posts per row:** show 1 to 6 posts side by side in a column (1 2 3 4 / 5 6 7 8 with 4, never the same post twice). **For you** and **Following** share one layout and start with 2; every other column starts with 1.
  - Posts keep their natural height and stack like bricks: each new post goes under the shorter side, so there are no empty gaps.
  - A column with 2 per row is twice as wide (a "2×" badge in its header), so each of its halves is exactly as wide as a normal column.
  - Scrolling and loading more posts work as normal, down and back up: each post tells X how far the shorter side grew, so X's own positions match the layout. Posts don't jump, vanish or swap sides when you scroll back up.
  - It applies only on the column's start page; a post opened inside the column shows normally.
- **Per-column controls:** Back (when you open a post inside a column), scroll to top, refresh, open in a new tab, remove.
- **Auto-refresh** per column: off, 1, 2, 5 or 15 minutes. It refreshes only when the column is idle at the top, so it never moves what you are reading. A green dot marks live columns.
- **Search:** the search button in the rail (or /) opens a search box. Enter opens the latest posts in a new Search column, or shows the column already open for those words. X's own search box sits in a sidebar that a column has no room for.
- **Rail:** every column has a colour-coded button with its number; the columns on screen are marked. Buttons show a tooltip with their keyboard shortcut. The zoom button opens a small panel with a slider, presets and Columns on screen.
- **Menus and panels close** on a click anywhere outside them, also inside a column, and with Esc.
- **Keyboard:** N new post · A add column · / search (also inside a column) · R refresh all · 1–9 jump to a column (Alt+1–9 while inside a column) · + − 0 zoom · , settings · Esc close.
- Wide columns use their whole width (X normally stops at 1280 px), and X's Grok/Chat bubbles and mobile bottom bar are hidden in columns.
- **Resize a column** by dragging its right edge: it follows the mouse exactly and a badge shows the width. Double-click the edge for automatic width. A column you resize, or set to S, M, L or XL in its menu, keeps that width until you add or remove a column while "Fill the screen" is on.
- **Scroll sideways** once the columns are wider than the screen: the mouse wheel over a column header moves the deck left and right (also Shift + wheel, or the scrollbar), and it stops at column edges.
- **Drag a column by its header** to reorder it. The column lifts with a glow and follows the mouse, the other columns slide aside, and a glowing slot shows where it will land. On release it settles with a spring. The deck scrolls sideways near the edges. This uses CSS order, so the columns never reload.
- **New post** opens X's own composer floating over the deck. Esc or a click outside closes it.
- **Gentle loading.** Columns load one after another, with shimmering placeholders, instead of starting every X app at once.
- **No dialogs or browser prompts.** Everything happens in side panels and small menus.
- **Works with xLoader** v1.0.51 or newer: download buttons appear in every column.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open https://raw.githubusercontent.com/abd3lraouf/xDeck/main/xDeck.user.js and click **Install**. Tampermonkey then updates it by itself.
3. Open **x.com**. The deck replaces the Home page; links to posts and profiles still open normally.

**Classic X:** the last button in the rail switches the current tab back to normal X until you close the tab. To get the deck back, use the Tampermonkey menu item **Open xDeck** or open a new tab. To show the deck only at **https://x.com/i/xdeck**, turn off *Open the deck on x.com* in the deck settings.

## How it works, and why it is safe

X serves its pages with `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self' https://x.com …`, so X already allows x.com to frame x.com.

- On `x.com`, `x.com/home` and `x.com/i/xdeck` the script stops X's app from loading and builds the deck instead.
- Each column is an `<iframe>` of a normal x.com page, named `xdeck:<id>`.
- In such a frame the script only adds a few CSS rules.
- **Posts per row** works with X's own list, which only keeps the posts near the screen and measures each one the moment it is added. The height and position of every post are stored in a CSS rule for its place in the list (`li[data-index="…"]`), not on the post itself. So a post that X adds again while you scroll back up has the right size at once, and X never sees a wrong height.

Comparable browser extensions such as ReDeck remove X's `Content-Security-Policy` and `X-Frame-Options` headers for all of x.com. xDeck changes no headers and needs no extension permissions.

Settings stay in Tampermonkey storage (`GM_setValue`) and never leave the browser. The script makes no network requests of its own.

## Memory

Every column runs a full X web app, roughly 150–300 MB each. Eight columns is comfortable on a 32 GB machine.

## Tests

```
node tests/model.test.cjs
```

The tests cover column URLs and input checks (custom pages must stay on x.com and can't open the deck inside itself), same-page detection, the cleanup of stored settings, the brick layout, and the auto zoom.

## Related projects

- [ReDeck](https://chromewebstore.google.com/detail/kbipcnjpdpicihheehhcmjmgdlaffbfi): a Chrome extension with the same iframe idea. It has no licence, and no code from it is used here.
- [Open-Deck](https://github.com/kawa-nobu/Open-Deck) (MIT): an extension with the same idea.
- [OldTweetDeck](https://github.com/dimdenGD/OldTweetDeck) (MIT): brings back the classic TweetDeck client.
