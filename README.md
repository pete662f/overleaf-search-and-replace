<img src="assets/icon.svg" width="64" height="64" alt="">

# Overleaf Search & Replace

A Chrome extension for Overleaf that adds:

- **Replace across all files** to Overleaf's project search.
- **Download PDF with comments**: the compiled PDF with the Review panel's comments
  attached as PDF comments, ready for review in Adobe Acrobat, Preview, Edge and
  other PDF readers.

The replace feature puts a "Replace with…" box under the search box in Overleaf's **Search** panel
(the magnifying glass in the left rail). It uses the same search text and the same
`Aa` (match case), `[.*]` (regular expression) and `W` (whole word) toggles.

## Install

1. Download the zip from the
   [latest release](https://github.com/pete662f/overleaf-search-and-replace/releases/latest)
   and unzip it.
2. Open `chrome://extensions` in Chrome (or Edge/Brave) and turn on
   **Developer mode** (top right).
3. Click **Load unpacked** and choose the unzipped folder. Keep that folder:
   Chrome loads the extension from it.
4. Reload any open Overleaf project tab.

Chrome only allows one-click installs from the Chrome Web Store; until the
extension is listed there, the steps above are the way to install it.

## Releasing

Bump `"version"` in `extension/manifest.json` and merge to `main`. GitHub Actions
then zips the `extension` folder and publishes a release `v<version>` with the zip
attached. Every push and pull request also builds the zip as a workflow artifact.

### Chrome Web Store (optional)

The same workflow can upload and publish each new version to the Chrome Web Store.
It stays switched off until these repository secrets exist:

| Secret | What it is |
| --- | --- |
| `CWS_EXTENSION_ID` | The extension's ID, shown after the first manual upload |
| `CWS_PUBLISHER_ID` | Your publisher ID from the developer dashboard |
| `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN` | Google OAuth credentials for the Chrome Web Store API ([how to get them](https://github.com/fregante/chrome-webstore-upload-keys)) |

The very first upload has to be done by hand in the
[developer dashboard](https://chrome.google.com/webstore/devconsole) (a one-time
US$5 registration fee applies); after that, releases go to the store automatically.

## Developing

Load the `extension` folder itself with **Load unpacked**, edit, then press the
reload button on the extension's card in `chrome://extensions` and reload Overleaf.

## Replace across all files

1. Open the Search panel and type what to find.
2. Type the new text in **Replace with…** and press **Replace…** (or Enter).
3. A preview takes the place of the search results and lists every match in every
   file, showing the old text crossed out and the new text next to it. Untick a file
   or a single match to leave it alone. If you change the search or the new text,
   press **Update preview**.
4. Press **Replace N matches** at the bottom of the panel, or **Cancel** (or Esc) to
   go back to the search results.

The extension opens each file in the editor in turn, makes the change there, and
returns to the file you were on. Because the edits go through the normal editor:

- they sync to Overleaf and your collaborators like normal typing,
- they show up as tracked changes when track changes is on,
- you can undo them: open a file and press ⌘Z / Ctrl+Z (once per file).

If a file changes after the preview (for example a collaborator is typing in it),
and you had unticked some of its matches, that file is skipped and you are asked to
preview again, so nothing you unticked is replaced by accident.

### Regular expression mode

With `[.*]` on, the replacement can use `$1`, `$2`… for groups, `$&` for the whole
match, `$<name>` for named groups and `$$` for a literal `$`. As in Overleaf's own
replace, `\n` and `\t` mean newline and tab and `\\` means one backslash, so to
write `\gls` in regex mode type `\\gls`. With `[.*]` off, the replacement is
inserted exactly as typed.

## Download PDF with comments

In the PDF preview's toolbar, next to the download button, there is a
speech-bubble button (**Download PDF with review comments**). It:

1. recompiles first if the project changed since the last compile,
2. takes every open (unresolved) comment thread from the Review panel,
3. finds where each comment's text is in the PDF and highlights exactly those
   words, with the whole thread (names, dates, replies and the file and line it
   came from) as the highlight's note,
4. downloads `<project name> (with comments).pdf`.

If the exact words can't be matched (for example the comment covers a
`\cite{…}` that shows up as "[3]"), the whole line is highlighted. A comment on a
figure becomes a note icon at that spot. Comments that can't be found in the PDF
at all (for example in the preamble) become notes in the top-left corner of page 1,
marked "Not found in the PDF". Resolved comments are left out.

Exact-word highlights use the text of the PDF preview, so keep the PDF preview
open in Overleaf when you press the button; without it, comments are highlighted
line by line.

## How it works

`extension/src/replace.js` runs in the Overleaf page and uses the hooks Overleaf
provides for browser extensions (`window.overleaf.unstable.store` and the
`UNSTABLE_editor:extensions` event), plus Overleaf's own file list and "open file"
function. Overleaf marks these as unstable, so an Overleaf update could break the
extension; if the replace box stops appearing or files fail to open, that is the
likely cause.

`extension/src/pdf-comments.js` reads comments from Overleaf's `/threads` and
`/ranges` endpoints, finds their place with Overleaf's SyncTeX lookup (the one
behind "go to location in PDF"), and writes standard PDF highlight and note
annotations with [pdf-lib](https://pdf-lib.js.org) (MIT, bundled in
`extension/vendor`).

Only text files (`.tex`, `.bib`, `.md`, …) are searched; images and other uploaded
files are skipped. Works on overleaf.com.
