// Returns [{ fields, line }], where line is the physical line the record starts on.
// A quote mark in the wrong place is an error, never a guess. Two of them can hide the line break
// between two customers, and the columns still add up.
export function parseCsv(input) {
  const text = input.replace(/\r\n?/g, '\n');
  const records = [];
  let fields = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let line = 1;
  let start = 1;
  const endField = () => {
    fields.push(field.trim());
    field = '';
    closed = false;
  };
  const endRecord = () => {
    endField();
    if (fields.some(Boolean)) records.push({ fields, line: start });
    fields = [];
    start = line + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else { field += c; if (c === '\n') line++; }
    } else if (c === ',') endField();
    else if (c === '\n') { endRecord(); line++; }
    else if (c === '"' && !closed && !field.trim()) quoted = true;
    else if (c === '"' || (closed && c.trim())) throw new Error(`line ${line} has a stray double quote. Remove it, or put the whole value in double quotes and write each quote inside it twice.`);
    else field += c;
  }
  if (quoted) throw new Error(`the quote opened on or after line ${start} is never closed`);
  endRecord();
  return records;
}

const cell = (value) => {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export const toCsv = (columns, rows) =>
  [columns, ...rows.map((row) => columns.map((c) => row[c]))].map((r) => r.map(cell).join(',')).join('\n');
