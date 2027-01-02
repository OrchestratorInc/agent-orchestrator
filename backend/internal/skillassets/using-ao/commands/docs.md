# Docs

A document is an ordinary Markdown artifact, `<name>.md`. The user types straight
into it, formats it, and adds lists, checklists and tables by hand, and each
change is written into your file as Markdown. Only sessions whose instructions
have a Docs section have this preview; otherwise the file shows as before.

## The file

Write the Markdown you would write by hand. There is no special name or format.

- The user can edit headings, paragraphs, lists, checklists (`- [ ]`), quotes,
  GitHub alerts (`> [!NOTE]`), fenced code, tables, and bold, italic,
  struck-through, code and linked text.
- Mermaid diagrams, formulas and images show drawn, and the user edits their
  source in a box beside them.
- Footnotes are changed only in the source, and so is raw HTML, which shows as
  text.
- Keep images beside the file and link them with relative paths:
  `![Queue depth over one week](queue-depth.png)`. Do not embed `data:` URLs.
- Files over 256 KB cannot be edited by hand.

## Working on it

- Register it once: `ao artifact add <name>.md`.
- The user may be typing in the document while you work. Read the file again
  right before each edit, change only the lines you mean to, and leave every
  other character as it is. Do not rewrite or reformat the whole file.
- Changes to different blocks are merged. If you and the user change the same
  words, both versions stay in the document and the user picks one, so do not
  rewrite a block they are working on unless they asked.
- Write a long document in steps: the title and headings first, then one section
  at a time, so the user can read along.
- Make a Word or PDF file only when the user asks for that format.
