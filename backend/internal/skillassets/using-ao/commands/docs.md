# Docs

A document is one HTML artifact named `<name>.doc.html`. The user sees it in a
document editor: they type in it, format it, and add lists, tables and pictures
by hand, and each change is written into your file. Only sessions whose
instructions have a Docs section have this preview; otherwise the file shows as
an ordinary page.

## The file

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Moving the queue to Postgres</title>
    <style>
      body { max-width: 46rem; margin: 0 auto; padding: 48px 24px; font: 16px/1.65 system-ui, sans-serif; }
      table { border-collapse: collapse; }
      th, td { border: 1px solid #ccc; padding: 6px 12px; text-align: left; vertical-align: top; }
      img { max-width: 100%; }
    </style>
  </head>
  <body>
    <h1>Moving the queue to Postgres</h1>
    <p>We run two stores today. This plan leaves <strong>one</strong>.</p>

    <h2>Steps</h2>
    <ul>
      <li><input type="checkbox" checked disabled> Copy the jobs table</li>
      <li><input type="checkbox" disabled> Switch the workers over</li>
    </ul>

    <table>
      <tr><th>Store</th><th>Monthly cost</th></tr>
      <tr><td>Redis</td><td>$140</td></tr>
    </table>

    <figure>
      <img src="queue-depth.png" alt="Queue depth over one week">
      <figcaption>Queue depth, last week</figcaption>
    </figure>
  </body>
</html>
```

- Put every block straight inside `<body>`, with no `<main>`, `<div>` or
  `<section>` around them, and close each one with its own tag. No text goes
  straight in `<body>`.
- Blocks the user can edit: `<h1>` to `<h6>`, `<p>`, `<ul>`, `<ol>`,
  `<blockquote>`, `<pre><code>`, `<hr>`, `<table>`, `<figure>` with one `<img>`
  and an optional `<figcaption>`, and `<img>`.
- Inside text: `<strong>`, `<em>`, `<u>`, `<s>`, `<code>`, `<a href>`, `<br>`,
  `<sub>`, `<sup>`, `<mark>`, `<kbd>` and `<img>`.
- A checklist is a `<ul>` whose every `<li>` starts with
  `<input type="checkbox" disabled>`, with `checked` for a done item.
- Anything else, such as an inline `<svg>` drawing or a `<details>`, shows in the
  document but cannot be edited by hand. Do not put a comment inside a block:
  that makes the block uneditable too.
- The editor uses Orchestrator's own document look, not your `<style>`. Keep the
  style small: it is only for the plain page. Do not carry meaning in a class, a
  colour or a script.
- Embed small images as `data:` URLs or keep them beside the file with relative
  links.

## Working on it

- Register it once: `ao artifact add <name>.doc.html`.
- The user may be typing in the document while you work. Read the file again
  right before each edit, change only the blocks you mean to, and leave every
  other character as it is. Do not regenerate the whole file from a script.
- Changes to different blocks are merged. If you and the user change the same
  words, both versions stay in the document and the user picks one, so do not
  rewrite a block they are working on unless they asked.
- Write a long document in steps: the title and headings first, then one section
  at a time, so the user can read along.
- Make a Word or PDF file only when the user asks for that format.
