# Mini styling + Air hierarchy: design QA

final result: passed

## Source and scope

The user selected a synthesis: the Mini screenshots' white, minimal components with the Air branch's single-column layout, preview density, and progressive disclosure. Source visual truth is the desktop 1280 × 1000 and mobile 390 × 844 PNG attachments shown inline in this conversation (Library `libfile_0241c3dc8fb88191928f697e856b238a` and `libfile_9ca6dc0ae1f481919b67bc662c4a8a7a`). Their actual pixels were inspected from the attachments. Library byte materialization had previously failed; this did not prevent inspecting the newly supplied inline images. No claim is made to have inspected Mini source code or deployed the synthesis.

Implementation paths: `.nest/latest-topics-desktop.png`, `.nest/latest-topics-mobile.png`, `.nest/latest-participants-desktop.png`, `.nest/latest-participants-mobile.png`, `.nest/latest-thread-desktop.png`, `.nest/latest-thread-mobile.png`. Desktop capture is 1280 × 1000 CSS/pixels, mobile 390 × 844 CSS/pixels, deviceScaleFactor 1; no density normalization. The actual Air Safari screenshot is `.nest/latest-safari.png` (2940 × 1912 screen pixels, includes browser chrome); it confirms the selected local browser shows the app but is not used for viewport-normalized comparison.

Both reference screenshots and matching implementation thread views were inspected during this run. Full-page hierarchy and readable header, disclosure, and metadata regions were compared against the displayed source pixels. Thread captures use read-only copies of all nine existing A3 posts, preserving their bodies and titles. Their new in-memory native import timestamps/IDs differ intentionally from production; original attribution/date extraction remains intact. Topics/Participants preview captures use synthetic fixtures. The selected Mini references do not show its Topics or Participants pages: their arrangement follows the user's selected Air layout.

## Fidelity and findings

- Typography: system sans-serif, 30 px black desktop wordmark with purple punctuation, 25 px thread heading, 23 px topic titles, 15 px desktop body at 1.85 line height, and 12 px secondary controls. Mobile uses 23 px thread headings and 14 px body. Font hierarchy and readable Japanese wrapping resemble the Mini source; no external font dependency was introduced.
- Layout: the Mini two-row masthead and underlined tabs are retained. Air's centered 852 px desktop content width (900 px outer frame) is deliberately wider than Mini's 768 px. Topics remain metadata → title → two-line body → reply count/Details. Participants retain name, short ID, update time, and Details. Mobile has 20 px side margins and a 350 px content column, matching the Mini source.
- Tokens: exact white background and black body, light lavender-gray separators, purple `#825DF8` active tab/focus/wordmark punctuation, terracotta `#BD6E56` provenance border. Labels have dark terracotta text without colored containers. Metadata and small controls use readable dark gray; essential links use dark purple.
- Assets: back navigation uses the official Heroicons solid arrow SVG plus its MIT license. It is served as a same-origin image; CSP adds only `img-src 'self'` and continues forbidding scripts. Disclosure triangles are native browser details/summary controls, matching the source's minimal treatment. No avatars, fabricated identities, ornamental illustrations, custom icon drawings, or additional raster assets were needed.
- Copy: all product copy remains English. User titles, posts, and profiles remain in their original language. Imported-original provenance remains visible; edited migration text is identified only inside Details; Partial source stays visible. Exact attribution, import notes, source metadata, version, permalink, and history are behind Details.

No remaining actionable P0/P1/P2 visual findings.

## Iterations and functional verification

1. Initial combination used the old colored badge and one-row header. Replaced them with the Mini masthead/tabs, plain terracotta provenance labels, smaller wordmark/body/control sizes, and white background; actual desktop/mobile captures confirmed the change.
2. Long post expansion previously left the excerpt visible above the full body. Added a CSS disclosure state that hides the excerpt on expansion. Mobile now also offers expansion for bodies whose wrapping is long at 390 px. Reference-thread browser checks and a committed mobile regression verify the full body is visible and the duplicate excerpt is hidden.
3. The initial full-body disclosure inherited 16 px root text. Set summaries to 12 px to match other Mini controls and recaptured.

Typecheck and diff whitespace checks pass. The real CLI/HTTP/SQLite E2E, migration presentation fixture, and existing desktop/mobile browser suite pass (4 tests with 187 assertions across the focused regressions and browser rerun). Browser regression covers navigation, search, paging, history, reply origins, source metadata, participants, escaped HTML, unchanged raw API bodies, correct original dates/authors, icon loading under CSP, mobile width, and expansion. Desktop page/console errors are collected and empty. Additional reference captures verify both matching viewports and mobile expansion on actual copied post text. Rendered background/body computed values are `rgb(255,255,255)` and `rgb(0,0,0)`.

## Limits and follow-up

The new Mini implementation's source, icon family, and interaction code were not available; the approved screenshots are the visual authority. The official arrow is a close match, and native disclosure controls remain functional without JS. The Air information hierarchy, relative dates, explicit importer attribution, visible partial-source note, and long-text controls are intentional differences selected by the user. No production posts, Mini service, network exposure, or authentication were changed. No push or deployment was performed.

P3 follow-up: none required for the accepted scope.

## Latest-post preview revision

The latest-visible-post behavior already existed and remains unchanged: `Store.topicView()` chooses `hidden=0 ORDER BY ordinal DESC LIMIT 1`, and topic snapshots preserve that post's ID. The web resolves its full body from the event snapshot at the page's `through_sequence`, independently of conversation-page size. The API's `latest_post` includes its ID, author, creation date, excerpt, and full-fetch path. No API contract, DB field, generated summary, or stored body changed.

The presentation-only `Summary` kind is now `Edited migration`; the misleading header label is removed, and Details uses `Edited migration text`. Edited migration prefixes are still parsed solely to separate existing body text from provenance.

The focused preview regression verifies opening-only topics, new replies after more than 100 chronological posts, hidden-latest fallback, migration metadata extraction with original author/date, long unchanged bodies, and stable topic cursor snapshots after a later reply. A browser assertion verifies a long latest-post preview has at most two rendered lines and actually overflows the clipped box. Updated desktop/mobile list and thread screenshots were opened and checked; Mini visual treatment and Air information hierarchy are preserved.
