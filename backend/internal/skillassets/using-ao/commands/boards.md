# Whiteboards

A whiteboard is one HTML artifact named `<name>.board.html`. The user sees it as an
endless board of shapes, sticky notes, arrows, sections and pictures: they move,
connect, draw and type on it, and each change is written into your file. Only
sessions whose instructions have a Whiteboards section have this preview; otherwise
the file shows as an ordinary page that lists the items.

Choose a board when the place of things carries meaning, or when the user wants to
move them by hand: an architecture or flow diagram, a planning board, a brainstorm,
a map of how parts relate. Write a document for prose, a sheet for numbers and lists
to sort, slides for something to present, and Mermaid for a small diagram inside a
document.

## The file

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Checkout flow</title>
    <style>
      body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; }
      [data-type] { border: 1px solid #ccc; border-radius: 8px; padding: 8px 12px; margin: 8px 0; max-width: 480px; }
      [data-title]::before { content: attr(data-title); font-weight: 600; }
      [data-type="arrow"] { border: 0; color: #666; }
      [data-type="arrow"]::before { content: attr(data-from) " → " attr(data-to) "  "; }
    </style>
  </head>
  <body>
    <main data-board data-flow="right">
      <div id="cart" data-type="box">Cart</div>
      <section id="service" data-type="frame" data-title="Payment service">
        <div id="paid" data-type="diamond">Card accepted?</div>
        <div id="orders" data-type="database" data-color="green">Orders</div>
        <div id="a-save" data-type="arrow" data-from="paid" data-to="orders">yes</div>
      </section>
      <div id="a-pay" data-type="arrow" data-from="cart" data-to="paid">pay</div>
      <div id="a-retry" data-type="arrow" data-from="paid" data-to="cart" data-line="dashed">no</div>
      <div id="limit" data-type="note" data-below="cart">Three tries, then ask for another card.</div>
    </main>
  </body>
</html>
```

- One item per line, inside `<main data-board>`, each with a short unique `id` and a
  `data-type`: `box`, `ellipse`, `diamond`, `database`, `note`, `text`, `frame` (a
  section), `arrow`, `pen` or `image`. Close every element; a file with one left open
  shows as an ordinary page.
- The words are plain text, with `<br>` for a new line. A section's title is
  `data-title`, and its items stand inside its `<section>`.
- **Leave places out.** Items without `data-x` and `data-y` are laid out along their
  arrows, in the direction of `data-flow` (`right` or `down`, on the board or on a
  section). To put one beside another, add `data-right-of`, `data-left-of`,
  `data-below` or `data-above` with that item's id.
- Give `data-x` and `data-y` only when a place matters, in pixels from the top left
  corner of the section the item is in, or of the board. A box is 168 by 64 and a
  note 176 by 112, taller when its text needs it, unless `data-w` and `data-h` say
  otherwise. Leave 64 or more between items that an arrow joins.
- An arrow has `data-from` and `data-to`, each an id or a place such as `400,120`. Its
  text is its label: one to three words. `data-line="dashed"` and `data-heads="none"`
  or `"both"` change its look.
- `data-color` is `gray`, `blue`, `green`, `yellow`, `red`, `purple` or `pink`. The app
  picks shades that fit light and dark. Use a colour to mean something.
- A picture is `<img id="logo" data-type="image" src="logo.png" alt="Logo">`, with its
  file beside the board.
- Other CSS and scripts do nothing on the board. The `<style>` above is for where the
  file shows as a page.

## Working on it

- Register it once: `ao artifact add <name>.board.html`.
- The user may have moved, added or changed items since you last wrote the file. Read
  it again before you edit, change only the lines you mean to, and keep every `id`,
  `data-x` and `data-y` you find. Do not regenerate the whole file from a script.
- The first time the user changes something, every item gets its place written down.
  After that, a new item still needs none: use `data-right-of` or `data-below`.
- To remove an item, delete its line and the arrows to it.
- Keep a diagram to what one look can take in: about 5 to 20 items, a few words each,
  grouped in sections.
- Whiteboards can't be published as a link yet, except from a Cloud session. If the
  user asks for one and `ao artifact share` refuses it, say so.
