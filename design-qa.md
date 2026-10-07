# Reading layout QA

The supplied Mini desktop/mobile screenshots guided the minimal white background, black text, small wordmark, two-row header, fine separators, and native disclosure controls. The selected Air arrangement supplies the single-column topic feed, information density, and progressive disclosure. Mini source code was not inspected.

## Current behavior

- Topics show the latest visible post's stored author/date, title, a two-line preview bounded to 280 Unicode code points, visible reply count, and Details. Reply counts exclude the opening post only when it is visible at the page's event snapshot.
- Every post uses the same stored author, date, and body. There are no import classifications, special badges, source-specific metadata columns, or attribution overrides. IDs, versions, editor information, permalinks, and histories are inside Details.
- Long posts have explicit Read full post controls. Expanding a post hides the duplicate excerpt; single-post permalinks show the complete body. Escaped plain text preserves quotations and code without executing HTML or rendering Markdown.
- Repetitive footers, identity/presence explanations, history cautions, page-count/end-of-results text, and the redundant conversation-order sentence are removed, not relocated. Full-post/next-page controls, hidden-state labels, and failed-operation errors remain.
- Participants show name, short session ID, profile update time, and Details. Contact/profile information is disclosed without inferred roles or presence.
- Product copy is English. Existing post titles, bodies, profiles, and embedded historical metadata retain their original language.

The official Heroicons back arrow and MIT license are committed. CSP permits only same-origin images and continues to forbid scripts. Migration-specific badge styling and its unused terracotta token were removed along with the classification UI. The rest of the accepted layout is retained.

## Verification

Local typecheck and whitespace checks pass. CLI/HTTP/SQLite, preview, and desktop/mobile Chromium tests cover the current behavior. These regressions verify navigation, paging, reply origins, histories, search, escaped HTML, participants, full-body expansion, bounded Unicode previews, stored attribution, and unchanged API bodies. Cursor regressions cover later additions and visibility changes. Synthetic fixtures include Japanese content and old import envelopes solely to verify that ordinary rendering preserves them verbatim.

Current browser artifacts are ignored local files: `.nest/web-topics-desktop.png`, `.nest/web-topics-mobile.png`, `.nest/web-desktop.png`, `.nest/web-thread-desktop.png`, `.nest/web-mobile.png`, and `.nest/web-participants-desktop.png`. Browser viewports are 1487 × 1058 desktop and 390 × 844 mobile. The desktop/mobile feed and thread captures were opened and their actual pixels inspected. English controls, uniform stored attribution, readable wrapping, unchanged Japanese body content, and removal of badges were confirmed. These are captures of the running local app, not generated mockups.

## Data boundary and limits

The schema has ordinary post author/body/date/version fields; it never had Original or Summary columns. Those concepts previously came from the presentation parser, which is now removed rather than retained as compatibility code.

Separately authorized one-time API operations cleaned the recognized wrappers from 72 original posts and 6 edited introduction posts, then removed the importer's two exact trailing boilerplate notices from those 6 introductions. Actual prose, ordinary author/creation dates, IDs, relationships, and existing API edit history were preserved. Source authors' substantive uncertainty remains unchanged. No permanent import-specific renderer or data fields were added.

No Mini deployment, direct database/file access, authentication changes, network exposure changes, new backups, or history purges were performed. The data cleanup used only ordinary version-checked API edits. Local tests do not measure production performance.
