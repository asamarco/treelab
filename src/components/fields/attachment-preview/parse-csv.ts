const CANDIDATE_DELIMITERS = [",", ";", "\t"] as const;
type Delimiter = (typeof CANDIDATE_DELIMITERS)[number];

const SNIFF_CHARS = 8192;

export function parseCsv(text: string, hint?: Delimiter): { delimiter: Delimiter; rows: string[][] } {
  const delimiter = hint ?? sniffDelimiter(text);
  return { delimiter, rows: parseRows(text, delimiter) };
}

function sniffDelimiter(text: string): Delimiter {
  let sample = text.slice(0, SNIFF_CHARS);
  if (text.length > SNIFF_CHARS) {
    const lastBreak = sample.lastIndexOf("\n");
    if (lastBreak > 0) sample = sample.slice(0, lastBreak);
  }

  let best: Delimiter = ",";
  let bestScore = { consistent: 0, width: 0 };
  for (const candidate of CANDIDATE_DELIMITERS) {
    const widthCounts = new Map<number, number>();
    for (const row of parseRows(sample, candidate)) {
      widthCounts.set(row.length, (widthCounts.get(row.length) ?? 0) + 1);
    }

    let width = 0;
    let consistent = 0;
    for (const [rowWidth, count] of widthCounts) {
      if (count > consistent || (count === consistent && rowWidth > width)) {
        width = rowWidth;
        consistent = count;
      }
    }

    if (width < 2) continue;
    if (consistent > bestScore.consistent || (consistent === bestScore.consistent && width > bestScore.width)) {
      best = candidate;
      bestScore = { consistent, width };
    }
  }
  return best;
}

function parseRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; ) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && field === "") {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else {
      field += ch;
      i += 1;
    }
  }

  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
