<img src="assets/icon.svg" width="64" height="64" alt="">

# Overleaf Search & Replace

A Chrome extension that adds **replace** to Overleaf's project-wide search.

It puts a "Replace with…" box under the search box in Overleaf's **Search** panel
(the magnifying glass in the left rail). It uses the same search text and the same
`Aa` (match case), `[.*]` (regular expression) and `W` (whole word) toggles.

## Install

1. Open `chrome://extensions` in Chrome (or Edge/Brave).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `extension` folder in this project.
4. Reload any open Overleaf project tab.

## Use

1. Open the Search panel and type what to find.
2. Type the new text in **Replace with…** and press **Replace…** (or Enter).
3. A preview lists every match in every file, showing the old text crossed out and
   the new text next to it. Untick a file or a single match to leave it alone.
4. Press **Replace N matches in M files**.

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

## How it works

`extension/src/replace.js` runs in the Overleaf page and uses the hooks Overleaf
provides for browser extensions (`window.overleaf.unstable.store` and the
`UNSTABLE_editor:extensions` event), plus Overleaf's own file list and "open file"
function. Overleaf marks these as unstable, so an Overleaf update could break the
extension; if the replace box stops appearing or files fail to open, that is the
likely cause.

Only text files (`.tex`, `.bib`, `.md`, …) are searched; images and other uploaded
files are skipped. Works on overleaf.com.
