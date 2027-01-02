# Sheets

A spreadsheet is one HTML artifact named `<name>.sheet.html`. The user sees it as
a spreadsheet: they type values and formulas, format cells, and add or delete
rows, columns and worksheets, and each change is written into your file. Only
sessions whose instructions have a Sheets section have this preview; otherwise
the file shows as an ordinary page with tables.

## The file

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Budget</title>
    <style>
      body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; }
      table { border-collapse: collapse; margin-bottom: 24px; }
      td, th { border: 1px solid #ddd; padding: 4px 8px; text-align: left; }
    </style>
  </head>
  <body>
    <table data-sheet="Budget">
      <colgroup><col style="width: 160px"><col style="width: 110px"></colgroup>
      <tr><th>Item</th><th>Cost</th></tr>
      <tr><td>Rent</td><td data-format="$#,##0">1200</td></tr>
      <tr><td>Food</td><td data-format="$#,##0">450</td></tr>
      <tr><td>Total</td><td data-format="$#,##0" data-formula="=SUM(B2:B3)">$1,650</td></tr>
    </table>
    <table data-sheet="Notes">
      <tr><td>Rent is due on the 1st</td></tr>
    </table>
  </body>
</html>
```

- Each `<table data-sheet="Name">` is a worksheet, in order. A name is unique, at
  most 31 characters, without `\ / * ? : [ ]`.
- Cells are placed by position: the first cell of the first `<tr>` is A1. Write an
  empty `<td></td>` for a blank cell and `<tr></tr>` for a blank row.
- Close every `<tr>`, `<td>` and `<th>`. Do not use `colspan`, `rowspan` or a table
  inside a cell: a file with any of these shows as an ordinary page.
- Write a value as plain text, unformatted: `1200`, `0.15`, `2026-12-30`, `TRUE`.
  Choose how it looks with `data-format`, an Excel number format such as `#,##0.00`,
  `$#,##0`, `0.0%` or `yyyy-mm-dd`.
- Write a formula in `data-formula`, starting with `=`, in English with commas
  between arguments: `=SUM(B2:B9)`, `=IF(C2>0,B2/C2,0)`, `='Q1 costs'!B4`. The cell's
  text is its last result, shown where the page is not a spreadsheet: put it there
  if you know it, or leave it empty. It is worked out again when the user edits.
- Add `data-text` to a cell whose digits are not a number, such as a phone number or
  `00123`.
- Set a look with inline `style` on the cell, only: `font-weight: bold`,
  `font-style: italic`, `text-decoration: underline` or `line-through`, `text-align`,
  `color` and `background-color`, with plain colours (`#f3f4f6`), not CSS variables.
  The spreadsheet does not show classes or other CSS. A `<th>` is bold.
- The spreadsheet follows the user's theme, light or dark. Leave `color` and
  `background-color` out unless a colour means something; text on a fill without a
  `color` is given one that can be read.
- Set a column's width with `<col style="width: …px">`, one for each column, and a
  row's height, when it needs one, with `<tr style="height: …px">`.
- Do not add scripts. Charts and merged cells are not supported yet.

## Working on it

- Register it once: `ao artifact add <name>.sheet.html`.
- The user may have changed cells, rows or sheets since you last wrote the file.
  Read it again before you edit, change only the cells you mean to, and keep the
  rest as they are. Do not regenerate the whole file from a script.
- When you add or remove rows or columns yourself, update every formula that points
  past them.
- Calculate with formulas, not with values you worked out: the user will change the
  inputs. Keep inputs in cells of their own rather than inside formulas.
- Put the most important columns first, one table per worksheet, with its headings in
  the first row.
- Make an Excel or CSV file only when the user asks for that format.
- Sheets can't be published as a link yet, except from a Cloud session. If the user
  asks for one and `ao artifact share` refuses it, say so.
