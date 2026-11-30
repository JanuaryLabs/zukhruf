// codecarbon 2.8.4 output_methods: the EmissionsData record of
// emissions_data.py and the CSV of file.py FileOutput, as pandas 3.1.0 reads
// and writes it.
import { existsSync } from 'node:fs';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { floatRepr } from '@zukhruf/python';

import { DataFrame } from './pandas.ts';

// emissions_data.py EmissionsData: the fields of a run, in codecarbon's order.
// The int fields are Python ints, the float fields Python floats; null is
// None.
export type EmissionsData = {
  readonly timestamp: string;
  readonly project_name: string;
  readonly run_id: string;
  readonly experiment_id: string;
  readonly duration: number;
  readonly emissions: number;
  readonly emissions_rate: number;
  readonly cpu_power: number;
  readonly gpu_power: number;
  readonly ram_power: number;
  readonly cpu_energy: number;
  readonly gpu_energy: number;
  readonly ram_energy: number;
  readonly energy_consumed: number;
  readonly country_name: string;
  readonly country_iso_code: string;
  // NaN (null) on a GCP region whose state cloud/impact.csv leaves empty.
  readonly region: string | null;
  readonly cloud_provider: string;
  readonly cloud_region: string;
  readonly os: string;
  readonly python_version: string;
  readonly codecarbon_version: string;
  // An int: count_cpus().
  readonly cpu_count: number;
  readonly cpu_model: string;
  // An int, or None without a GPU.
  readonly gpu_count: number | null;
  // None without a GPU.
  readonly gpu_model: string | null;
  // None on a cloud, where the tracker does not read the location.
  readonly longitude: number | null;
  readonly latitude: number | null;
  readonly ram_total_size: number;
  readonly tracking_mode: string;
  readonly on_cloud: 'N' | 'Y';
  // A float: the tracker sets pue to 1.0 (_set_from_conf(pue, "pue", 1.0, float)).
  readonly pue: number;
};

type Kind = 'str' | 'float' | 'int';

// The fields of EmissionsData in the order of the dataclass, and the Python
// type of each value.
const FIELDS = [
  ['timestamp', 'str'],
  ['project_name', 'str'],
  ['run_id', 'str'],
  ['experiment_id', 'str'],
  ['duration', 'float'],
  ['emissions', 'float'],
  ['emissions_rate', 'float'],
  ['cpu_power', 'float'],
  ['gpu_power', 'float'],
  ['ram_power', 'float'],
  ['cpu_energy', 'float'],
  ['gpu_energy', 'float'],
  ['ram_energy', 'float'],
  ['energy_consumed', 'float'],
  ['country_name', 'str'],
  ['country_iso_code', 'str'],
  ['region', 'str'],
  ['cloud_provider', 'str'],
  ['cloud_region', 'str'],
  ['os', 'str'],
  ['python_version', 'str'],
  ['codecarbon_version', 'str'],
  ['cpu_count', 'int'],
  ['cpu_model', 'str'],
  ['gpu_count', 'int'],
  ['gpu_model', 'str'],
  ['longitude', 'float'],
  ['latitude', 'float'],
  ['ram_total_size', 'float'],
  ['tracking_mode', 'str'],
  ['on_cloud', 'str'],
  ['pue', 'float'],
] as const satisfies readonly (readonly [keyof EmissionsData, Kind])[];

// A value of a frame: the text of a str, a number, a bool, or NaN (null).
type Value =
  | { readonly kind: 'str'; readonly text: string }
  | { readonly kind: 'int' | 'float'; readonly number: number }
  | { readonly kind: 'bool'; readonly bool: boolean }
  | null;

// The dtype of a column.
type Dtype = 'str' | 'int64' | 'float64' | 'bool' | 'object';

type Column = { readonly dtype: Dtype; readonly values: Value[] };

// file.py FileOutput: the CSV output_file_name in output_dir. "append" adds
// the row of each out to the rows of the file; "update" replaces the row of
// the run, which pandas 3.1.0 refuses (see out).
export class FileOutput {
  readonly outputFileName: string;
  readonly outputDir: string;
  readonly onCsvWrite: 'append' | 'update';
  readonly saveFilePath: string;

  constructor(
    outputFileName: string,
    outputDir: string,
    onCsvWrite: 'append' | 'update' = 'append',
  ) {
    this.outputFileName = outputFileName;
    if (!existsSync(outputDir))
      throw new Error(`Folder '${outputDir}' doesn't exist !`);
    this.outputDir = outputDir;
    this.onCsvWrite = onCsvWrite;
    this.saveFilePath = join(outputDir, outputFileName);
  }

  // has_valid_headers: the keys of the first row that csv.DictReader reads
  // are the fields of EmissionsData. A file of a header and no row raises
  // IndexError.
  async hasValidHeaders(): Promise<boolean> {
    const [header = [], ...rows] = csvRecords(
      await readFile(this.saveFilePath, 'utf8'),
    );
    const first = rows.find((row) => row.length > 0);
    if (first === undefined) throw new RangeError('list index out of range');
    return (
      first.length <= header.length &&
      header.length === FIELDS.length &&
      FIELDS.every(([field], index) => header[index] === field)
    );
  }

  // out(total, delta): the CSV with the row of total. FileOutput does not
  // read delta. A file whose header is not the fields of EmissionsData moves
  // to a backup, and a new file starts. pandas reads the rows that the file
  // has (pd.read_csv) and writes them again with the new row (pd.concat and
  // to_csv(index=False)), so the dtype of a column after the concat formats
  // each value: an int of a float64 column is written as a float. With
  // "update", a file with one row of the run raises pandas'
  // InvalidIndexError, because df.at takes no mask, and the file stays as it
  // was.
  async out(total: EmissionsData): Promise<void> {
    let fileExists = await isFile(this.saveFilePath);
    if (fileExists && !(await this.hasValidHeaders())) {
      await backup(this.saveFilePath);
      fileExists = false;
    }
    const row = rowOf(total);
    let columns: Column[];
    if (!fileExists) {
      columns = row.map((value) => ({ dtype: 'object', values: [value] }));
    } else {
      const read = readCsv(await readFile(this.saveFilePath, 'utf8'));
      if (this.onCsvWrite === 'update') {
        const runIds = read[FIELDS.findIndex(([field]) => field === 'run_id')];
        const matches =
          runIds?.dtype === 'str'
            ? runIds.values.filter(
                (value) => value?.kind === 'str' && value.text === total.run_id,
              ).length
            : 0;
        if (matches === 1)
          throw new TypeError(
            '.at-based indexing can only have scalar indexers; use .loc instead',
          );
      }
      columns = read.map((column, index) => concat(column, row[index] ?? null));
    }
    const rows = (columns[0]?.values ?? []).map((_, rowIndex) =>
      columns.map((column) => csvText(column, column.values[rowIndex] ?? null)),
    );
    await writeFile(
      this.saveFilePath,
      new DataFrame(
        FIELDS.map(([field]) => field),
        rows,
      ).toCsv(),
    );
  }
}

// The values of a record, each as the Python value that EmissionsData holds.
function rowOf(data: EmissionsData): Value[] {
  return FIELDS.map(([field, kind]) => {
    const value = data[field];
    if (value === null) return null;
    return kind === 'str'
      ? { kind, text: String(value) }
      : { kind, number: Number(value) };
  });
}

// pd.concat of a column with the column of one row that from_records makes:
// int64 and float64 make float64, bool and int64 make int64, two equal dtypes
// keep theirs, and the others make object (also bool and float64). A None
// makes an object column.
function concat(column: Column, value: Value): Column {
  return {
    dtype: concatDtype(column.dtype, dtypeOfValue(value)),
    values: [...column.values, value],
  };
}

function dtypeOfValue(value: Value): Dtype {
  if (value === null) return 'object';
  switch (value.kind) {
    case 'int':
      return 'int64';
    case 'float':
      return 'float64';
    default:
      return 'str';
  }
}

function concatDtype(left: Dtype, right: Dtype): Dtype {
  if (left === right) return right;
  if (left === 'bool' && right === 'int64') return 'int64';
  const numeric = (dtype: Dtype) => dtype === 'int64' || dtype === 'float64';
  if (numeric(left) && numeric(right)) return 'float64';
  return 'object';
}

// The text that to_csv writes for a value: a number of a float64 column is
// the repr of a float, a bool of an int64 column is 1 or 0, NaN and None are
// empty, and the others are str of their own type.
function csvText(column: Column, value: Value): string | null {
  if (value === null) return null;
  switch (value.kind) {
    case 'str':
      return value.text;
    case 'bool':
      if (column.dtype === 'int64') return value.bool ? '1' : '0';
      return value.bool ? 'True' : 'False';
    case 'int':
      return column.dtype === 'float64'
        ? floatRepr(value.number)
        : String(value.number);
    case 'float':
      return floatRepr(value.number);
  }
}

// The strings that pd.read_csv reads as NaN (na_values and keep_default_na).
const NA = new Set([
  '',
  '#N/A',
  '#N/A N/A',
  '#NA',
  '-1.#IND',
  '-1.#QNAN',
  '-NaN',
  '-nan',
  '1.#IND',
  '1.#QNAN',
  '<NA>',
  'N/A',
  'NA',
  'NULL',
  'NaN',
  'None',
  'n/a',
  'nan',
  'null',
]);

const INT = /^[+-]?\d+$/;
const FLOAT = /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|inf|infinity)$/i;
const TRUE = new Set(['True', 'TRUE', 'true']);
const FALSE = new Set(['False', 'FALSE', 'false']);

// pd.read_csv of a file whose header is the fields of EmissionsData: the
// columns with the dtype that the C parser infers. A column of ints is
// int64, of numbers or NaN float64 (also one of NaN only), of bools bool,
// and any other column is str, which keeps the text of each field; bools
// with NaN make object. A row with fewer fields gets NaN.
function readCsv(text: string): Column[] {
  const [header = [], ...records] = csvRecords(text);
  const rows = records.filter((record) => record.length > 0);
  for (const [index, row] of rows.entries())
    if (row.length > header.length)
      throw new Error(
        `Error tokenizing data. C error: Expected ${header.length} fields in line ${index + 2}, saw ${row.length}`,
      );
  return header.map((_, index) => {
    const fields = rows.map((row) => row[index] ?? '');
    const present = fields.filter((field) => !NA.has(field));
    const hasNa = present.length < fields.length;
    if (present.every((field) => INT.test(field)) && !hasNa && present.length)
      return {
        dtype: 'int64',
        values: fields.map((field) => ({ kind: 'int', number: Number(field) })),
      };
    if (present.every((field) => FLOAT.test(field) || INT.test(field)))
      return {
        dtype: 'float64',
        values: fields.map((field) =>
          NA.has(field) ? null : { kind: 'float', number: Number(field) },
        ),
      };
    if (present.every((field) => TRUE.has(field) || FALSE.has(field)))
      return {
        dtype: hasNa ? 'object' : 'bool',
        values: fields.map((field) =>
          NA.has(field) ? null : { kind: 'bool', bool: TRUE.has(field) },
        ),
      };
    return {
      dtype: 'str',
      values: fields.map((field) =>
        NA.has(field) ? null : { kind: 'str', text: field },
      ),
    };
  });
}

// The records of a CSV text with csv.QUOTE_MINIMAL: fields split by commas,
// a quoted field may hold commas, newlines and doubled quotes. A blank line
// is a record of no field.
function csvRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') {
      quoted = true;
      started = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
      started = true;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      if (started || field !== '') record.push(field);
      records.push(record);
      record = [];
      field = '';
      started = false;
    } else {
      field += char;
      started = true;
    }
  }
  if (started || field !== '') {
    record.push(field);
    records.push(record);
  }
  return records;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

// core/util.py backup: the file moves to <name>.bak, or to <name>_0.bak,
// <name>_1.bak and on when that file exists.
async function backup(filePath: string): Promise<void> {
  const path = resolve(filePath);
  const name = basename(path);
  let backupPath = join(dirname(path), `${name}.bak`);
  for (let index = 0; existsSync(backupPath); index++)
    backupPath = join(dirname(path), `${name}_${index}.bak`);
  await rename(path, backupPath);
}
