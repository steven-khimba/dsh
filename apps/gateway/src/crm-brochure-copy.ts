const sectionHeadings = new Set([
  'guide price', 'type of transaction', 'accommodation', 'description', 'location',
  'ground floor', 'first floor', 'second floor', 'upstairs (first floor)',
  'garden', 'additional information', 'items included in sale', 'services', 'ber',
  'viewing', 'contact information', 'directions', 'zoning', 'yard & equine facilities',
]);

interface CopyPart {
  heading: string;
  key: string;
  lines: string[];
}

export interface BrochureCopy {
  highlights: string[];
  accommodation: Array<{ name: string; dimensions: string; description: string }>;
  sections: Array<{ heading: string; lines: string[] }>;
  terms: { price: string; priceLabel: string; saleMethod: string };
  ber: string;
  eircode: string;
}

const normaliseHeading = (line: string) => line.replace(/:\s*$/u, '').trim();

function splitCopy(description: string) {
  const parts: CopyPart[] = [];
  let current: CopyPart = { heading: '', key: '', lines: [] };
  const push = () => {
    if (current.heading || current.lines.length) parts.push(current);
  };

  for (const sourceLine of description.split(/\r\n?|\n/u)) {
    const line = sourceLine.trim();
    if (!line) continue;
    const customHeading = /^##\s+(.{1,120})$/u.exec(line)?.[1]?.trim();
    const heading = customHeading ?? normaliseHeading(line);
    const key = heading.toLowerCase();
    if (customHeading || sectionHeadings.has(key)) {
      if (!customHeading && current.key === key) {
        current.lines.push(line);
        continue;
      }
      push();
      current = { heading, key, lines: [] };
      continue;
    }
    if (/^offers in excess of\s+€[\d,.]+$/iu.test(line)) {
      push();
      parts.push({ heading: 'Offers in excess of', key: 'price', lines: [line.replace(/^offers in excess of\s+/iu, '')] });
      current = { heading: '', key: '', lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  push();
  return parts;
}

const measurement = /(?:\d+(?:[.,]\d+)?\s*(?:m|metres?|ft|feet|′|')\s*(?:x|×)\s*\d+(?:[.,]\d+)?\s*(?:m|metres?|ft|feet|″|"|′|'))(?:\s*\([^)]{1,80}\))?/iu;

function accommodationRows(lines: string[]) {
  const rows: BrochureCopy['accommodation'] = [];
  let current: BrochureCopy['accommodation'][number] | undefined;
  const start = (line: string) => {
    const matched = measurement.exec(line);
    current = {
      name: (matched ? line.slice(0, matched.index) : line).trim().replace(/[-–—,:]+$/u, '').trim(),
      dimensions: matched?.[0].trim() ?? '',
      description: '',
    };
    rows.push(current);
  };

  for (const line of lines) {
    const looksLikeUndimensionedHeading = Boolean(current?.description)
      && line.length <= 80 && !/[.!?;:]$/u.test(line) && !/^[-•]/u.test(line);
    if (!current || measurement.test(line) || looksLikeUndimensionedHeading) {
      start(line);
    } else {
      current.description = [current.description, line].filter(Boolean).join(' ');
    }
  }
  return rows.filter(row => row.name);
}

const cleanHighlight = (line: string) => line.replace(/^\s*[•·▪◦*-]\s*/u, '').trim();
const accommodationHeadings = new Set([
  'accommodation', 'ground floor', 'first floor', 'second floor', 'upstairs (first floor)',
]);

export function parseBrochureCopy(description: string): BrochureCopy {
  const result: BrochureCopy = {
    highlights: [], accommodation: [], sections: [],
    terms: { price: '', priceLabel: '', saleMethod: '' }, ber: '', eircode: '',
  };

  for (const part of splitCopy(description ?? '')) {
    const lines = part.lines.filter(line => normaliseHeading(line).toLowerCase() !== part.key);
    if (!part.key || part.key === 'description') {
      result.highlights.push(...lines.map(cleanHighlight).filter(Boolean));
      continue;
    }
    if (part.key === 'guide price' || part.key === 'price') {
      result.terms.price = lines.join(' ');
      result.terms.priceLabel = part.heading;
      continue;
    }
    if (part.key === 'type of transaction') {
      result.terms.saleMethod = lines.join(' ');
      continue;
    }
    if (accommodationHeadings.has(part.key)) {
      result.accommodation.push(...accommodationRows(lines));
      continue;
    }
    if (part.key === 'ber') {
      result.ber = lines.join(' ');
      continue;
    }

    const sectionLines: string[] = [];
    for (const line of lines) {
      const match = /\b(?:eircode|postcode)\s*:\s*([A-Z0-9][A-Z0-9 -]{2,12})\b/iu.exec(line);
      if (match && !result.eircode) result.eircode = match[1]!.trim().toUpperCase();
      if (!match || line.replace(match[0], '').trim()) sectionLines.push(line);
    }
    if (sectionLines.length) result.sections.push({ heading: part.heading, lines: sectionLines });
  }

  if (!result.eircode) {
    const match = /\b(?:eircode|postcode)\s*:\s*([A-Z0-9][A-Z0-9 -]{2,12})\b/iu.exec(description);
    result.eircode = match?.[1]?.trim().toUpperCase() ?? '';
  }
  return result;
}
