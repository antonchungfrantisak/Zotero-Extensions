# Zotero Extensions

Two extensions for Zotero, the free program for collecting, reading and citing sources. They are for people who write notes by hand on PDF pages in Zotero, or who add text to PDF files there.

## What It Does

- **Global Notebook** (`global-notebook`) makes notebooks and Scratch Papers to write on with the pen of Zotero's PDF reader.
  - A notebook is a Zotero item with a PDF of blank, lined, grid or dotted A4 pages. New notebooks go into the selected collection.
  - Pages can be added, duplicated, moved and deleted, and the annotations on them move with their pages.
  - A Scratch Paper is a separate PDF for loose notes, titled with the date and time it was made.
  - An option in Preferences turns off Zotero's automatic sync and file sync while a notebook is open, and turns them on again afterward. It is off by default.
- **Text Annotation Defaults** (`text-annotation-defaults`) sets the text annotation tool to black at 8 pt whenever a PDF opens. The other annotation tools keep their settings.

## What You Need

Zotero 9 or 10 for desktop.

## Installation

Zotero installs an extension from an `.xpi` file, a zip archive with the extension's files at the top level. Build both files from the repository.

On macOS and Linux:

```sh
git clone https://github.com/antonchungfrantisak/Zotero-Extensions.git
cd Zotero-Extensions/global-notebook
zip -r ../global-notebook.xpi manifest.json bootstrap.js prefs.js icons vendor
cd ../text-annotation-defaults
zip -r ../text-annotation-defaults.xpi manifest.json bootstrap.js
```

On Windows, in PowerShell or the Command Prompt:

```bat
git clone https://github.com/antonchungfrantisak/Zotero-Extensions.git
cd Zotero-Extensions\global-notebook
tar.exe --format=zip -cf ..\global-notebook.xpi manifest.json bootstrap.js prefs.js icons vendor
cd ..\text-annotation-defaults
tar.exe --format=zip -cf ..\text-annotation-defaults.xpi manifest.json bootstrap.js
```

Then, in Zotero, open Tools > Plugins and drag each `.xpi` file onto the Plugins window.

## Use

Global Notebook adds two buttons to Zotero's main toolbar. The button with a sheet of paper makes a new Scratch Paper, and the button with a notebook opens a list of your notebooks and Scratch Papers. The Tools menu has the commands New Scratch Paper, Open Notebook, Choose Notebook, New Notebook in Selected Collection, Add Page After Current, and Preferences. Preferences sets the default number of pages of a new notebook, whether sync pauses while a notebook is open, and whether Global Notebook asks for the number of pages each time you make a notebook. The paper style of new pages is chosen in the PDF reader while a notebook is open.

Text Annotation Defaults needs no steps. It works from the start of Zotero.

## Limits

- Both extensions use internal parts of Zotero's PDF reader, and a Zotero update can stop them from working.
- Zotero does not update them by itself. To update, run `git pull`, build the `.xpi` files again and install them over the old ones.
- Text Annotation Defaults has no settings window. To use another color or size, change `TEXT_COLOR` and `TEXT_SIZE` at the top of `text-annotation-defaults/bootstrap.js` and build the `.xpi` again.

## Credits

Global Notebook includes [pdf-lib](https://github.com/Hopding/pdf-lib) 1.17.1 by Andrew Dillon (MIT License) to create and change the PDF files. The licenses of pdf-lib and of the packages inside it are in `global-notebook/vendor/pdf-lib.LICENSES.txt`.
