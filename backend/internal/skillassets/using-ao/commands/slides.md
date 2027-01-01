# Slides

A deck is one HTML artifact named `<name>.slides.html`. The user sees it as
slides, with a small picture of each down the side. They edit its text and add,
duplicate, reorder and delete slides by hand, and each change is written into
your file. Only sessions whose instructions have a Slides section have this
preview; otherwise the file shows as an ordinary page.

## The file

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Q3 review</title>
    <style>
      body { margin: 0; }
      :where(section[data-slide]) {
        position: relative; box-sizing: border-box; width: 1920px; height: 1080px;
        padding: 96px 120px; overflow: hidden; background: #fbfaf7; color: #1d1c1a;
        font: 36px/1.4 system-ui, sans-serif;
      }
      h1 { margin: 0 0 40px; font-size: 88px; line-height: 1.1; }
    </style>
  </head>
  <body>
    <section data-slide>
      <h1>Q3 review</h1>
      <p>What shipped, what slipped, what is next</p>
    </section>
    <section data-slide>
      <h1>Sign-ups grew 18%</h1>
      <p>Most of it came from the new onboarding.</p>
      <template data-notes>
        <p>Pause on the number, then <b>name the team</b>.</p>
        <ul><li>June: old onboarding</li><li>July: new onboarding</li></ul>
      </template>
    </section>
  </body>
</html>
```

- Every slide is a `<section data-slide>` directly inside `<body>`, closed with
  its own `</section>`. Nothing else in `<body>` is shown on the slides.
- A slide is exactly 1920 by 1080 px. Size everything in px, not `vw`, `vh` or
  media queries: the slide is scaled to fit. Content past the edge is cut off,
  so check that the longest slide fits.
- Put shared styles in `<head>` and give each slide its own background and text
  colour through them. Keep the base slide rule in `:where()`, as above, so that a
  class such as `.dark` wins over it. Choose a slide's layout with a class, not by its
  position or number (`:nth-child`, `#slide-3`): the user reorders slides.
- Write all visible text as plain HTML. Text that a script or CSS writes, or
  that is inside an image, cannot be edited by hand.
- Speaker notes go in one `<template data-notes>`, the last element inside their
  slide. They never show on the slide; the user reads and edits them under it.
  Use only `<p>`, `<ul>`, `<ol>`, `<li>`, `<b>` and `<i>`, with no attributes:
  anything else is dropped. Write what to say, not a copy of the slide. Anyone
  who gets the file or its published link can read the notes in its source.
- Do not add navigation, slide counters, scaling or presenter scripts.
- Embed small images as `data:` URLs or keep them beside the file with relative
  links.

## Working on it

- Register it once: `ao artifact add <name>.slides.html`.
- The user may have changed, moved or deleted slides since you last wrote the
  file, and written notes. Read it again before you edit, change only the slides
  you mean to, and keep the rest, notes included, as they are. Do not regenerate the whole file from a script.
- One idea per slide, a title that states it, and body text no smaller than
  28 px.
- Make a PowerPoint or PDF file only when the user asks for that format.
- Slides can't be published as a link yet, except from a Cloud session. If the user
  asks for one and `ao artifact share` refuses it, say so.
