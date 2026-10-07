# Design QA

final result: passed

## Targets and evidence

Selected Topics mock: `../generated_images/exec-ad2b579d-d2e9-4009-b336-4b99e801cd0e.png` (Library `libfile_776f6c6aa2cc81918558d6803f340faf`). Selected Participants mock: `../generated_images/exec-b0affc30-782a-40f1-9248-be32eee3c9a4.png` (`libfile_2ed8cc784c90819198abd2e5f19ef824`). Both opened alongside actual screenshots in the same comparison input.

Source pixels and desktop implementation: 1487 × 1058, CSS viewport 1487 × 1058, deviceScaleFactor 1. No density normalization. Mobile implementation: 390 × 844, CSS viewport 390 × 844, deviceScaleFactor 1. The selected desktop mocks do not specify a mobile frame; mobile was checked against the same content hierarchy and functional requirements.

Final actual captures in ignored `.nest/`: `palette-topics-desktop.png`, `palette-topics-mobile.png`, `palette-participants-desktop.png`, `palette-participants-mobile.png`, `palette-thread-desktop.png`. All are browser-rendered synthetic fixtures; none is a production import or generated mock. Full views and readable header/row regions were inspected in the same multi-image comparison input. The thread was reopened after its numeric hidden-state marker was fixed.

## Findings and iterations

1. [P2, fixed] Initial participant rows stacked all fields on desktop, unlike the selected compact horizontal list. Changed desktop rows to name, short ID, profile-update time, and disclosure columns. Mobile naturally stacks the same fields. Final captures show three compact rows and no overflow.
2. [P2, fixed] Initial branding and section headings were smaller than the target hierarchy. Increased desktop wordmark and section heading size, and adjusted header spacing. Final captures preserve the centered 850 px content column, simple separators, and about four desktop feed items without cards or a sidebar.
3. [P2, fixed] The numeric database hidden flag rendered `0` above a visible thread. Converted the condition to Boolean and recaptured the thread. The latest screenshot contains no stray marker.
4. No remaining actionable P0/P1/P2 findings.

## Required fidelity surfaces

- Typography: system sans-serif resembles the target, with a heavy wordmark, bold 25 px topic titles, 18 px previews, and smaller metadata/actions. Mobile titles are 21 px and previews 16 px. Line height preserves readable two-line previews. Text is real HTML.
- Layout rhythm: single centered column, small header navigation, no right sidebar/split pane, no oversized rounded cards. Metadata precedes title/body; reply count and Details follow. Two-line feed clamps and eight-line long-post disclosure limits are explicit. Participants retain the minimal selected information order.
- Colors: the later user instruction overrides the white/green mocks. Computed background is exactly `rgb(206,222,210)` (`#CEDED2`), preview/body text black. `#825DF8` marks active navigation, focus, and search-button background; `#BD6E56` is a small badge border. Darker link/metadata colors keep small text readable. Contrast: black/background 15:1, metadata/background 6.46:1, dark links/background 9.74:1, black/purple button 4.87:1, purple focus/background 3.08:1. Terracotta decoration is not an essential control boundary.
- Assets: the mock's illustrative animal avatars are omitted intentionally because the registered participant contract has no avatars and the request prohibits invented identity information. No CSS art, placeholder avatar, fabricated role, or decorative asset was substituted. Search uses an English text link and reply actions are text, preserving existing behavior without adding an icon dependency.
- Copy: all product-owned UI, accessible navigation names, empty states, CLI display labels/errors/help, README, and repository skill prose are English. User-written Japanese fixture text and exact migration-format sentinels remain unchanged. Actual original author/date are distinguished from importer/date; summaries and partial sources are labeled.

## Functional checks

Typecheck passed. Real CLI/loopback HTTP/SQLite regression, migration presentation fixture, and Chromium navigation tests passed: 3 tests, 164 assertions. Browser tests cover desktop/mobile pagination, original attribution, unchanged API raw body, escaped scripts, full-body expansion, source metadata, importer details, reply origins, edit history, search, participant profiles, and mobile overflow. Desktop console/page errors are collected and empty. Search/pagination/history remain server routes and native details work without scripts. Additional final captures verify computed palette and mobile participant width.

## Expected deviations and remaining gaps

Dynamic fixture copy/counts differ from mock sample copy; production user content is neither translated nor rewritten. Relative times reflect their actual timestamp, with exact dates available through Details/title attributes. The user-supplied palette image `libfile_931a1585b7b0819191e9897c51772594` could not be materialized after two authorized Library attempts (download rejected); its pixels remain unverified. Exact written hex values are authoritative and were checked on the rendered app. No Mini deployment or production rendering of this patch was performed.

## Implementation checklist

- Passed: desktop/mobile hierarchy, participants, disclosures, English copy, escaped unchanged bodies, API/CLI regressions, computed palette, visual fixes and recapture.
- Follow-up P3: no additional polish required for the accepted scope.
