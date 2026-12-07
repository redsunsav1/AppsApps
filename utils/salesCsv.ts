export const catalogColumns = ['number', 'building', 'section', 'floor', 'rooms', 'area', 'price', 'status', 'plan_image_url', 'avito_id'] as const;
export type CatalogColumn = typeof catalogColumns[number];

export type CatalogRow = Record<CatalogColumn, string>;

export function parseCatalogCsv(input: string): CatalogRow[] {
  const source = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trimEnd();
  const delimiter = source.split('\n', 1)[0].includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let finishedQuote = false;

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[index + 1] === '"') { field += '"'; index++; }
      else { quoted = false; finishedQuote = true; }
    } else if (char === delimiter || char === '\n') {
      row.push(field);
      field = '';
      finishedQuote = false;
      if (char === '\n') { rows.push(row); row = []; }
    } else if (char === '"' && !field && !finishedQuote) {
      quoted = true;
    } else if (char === '"' || finishedQuote) {
      throw new Error('Проверьте кавычки в CSV');
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('В CSV остались незакрытые кавычки');
  rows.push([...row, field]);
  const header = rows.shift()?.map(value => value.trim().toLowerCase()) || [];
  const required = ['number', 'floor', 'rooms', 'area', 'price', 'status'];
  if (new Set(header).size !== header.length || required.some(key => !header.includes(key))) {
    throw new Error('Нужны столбцы number, floor, rooms, area, price, status. Используйте шаблон CSV.');
  }
  return rows.filter(values => values.some(value => value.trim())).map((values, index) => {
    if (values.length !== header.length) throw new Error(`Строка ${index + 2} содержит неверное число столбцов`);
    return Object.fromEntries(catalogColumns.map(key => [key, (values[header.indexOf(key)] || '').trim()])) as CatalogRow;
  });
}
