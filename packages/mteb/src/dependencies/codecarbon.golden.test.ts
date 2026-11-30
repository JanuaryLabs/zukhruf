import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test as parameterized } from '@zukhruf/parameterized-test';

import type { EmissionsData } from './codecarbon-output.ts';
import {
  type CloudDetails,
  ConstantCpu,
  type GeoMetadata,
  type Place,
  RAPLFile,
  cloudEmissions,
  cloudGeography,
  cloudMetadataFrom,
  cpuPowerFromRegistry,
  cpuPowerTable,
  emissionsData,
  energyFromPowerAndTime,
  energyFromUjoules,
  geoFromGeoJsAnswer,
  geoMetadata,
  impactTable,
  powerFromWatts,
  powermetricsPower,
  privateInfraEmissions,
  ramPower,
  tdpOf,
} from './codecarbon.ts';
import { platformOf } from './python-platform.ts';

// fixtures/codecarbon/expected.json holds what codecarbon 2.8.4 gave for
// fixed inputs: the sha256 of its data files, the tables that pandas reads,
// units, emissions, clouds, TDPs, RAPL readings and powermetrics logs.
// generate.py makes it.
type Value = number | string | null;
type Outcome =
  | { readonly value: Value }
  | { readonly error: string; readonly message: string };

const expected: {
  readonly sha256: Readonly<Record<string, string>>;
  readonly cpu_table: readonly (readonly [string, string])[];
  readonly impact_table: readonly (readonly [string, string, number])[];
  readonly units: {
    readonly energy_from_watts_and_seconds: readonly (readonly [
      number,
      number,
      number,
    ])[];
    readonly from_ujoules: readonly (readonly [number, number])[];
  };
  readonly kwh: number;
  readonly private_infra: readonly (readonly [string, string, number])[];
  readonly cloud: readonly (readonly [string, Outcome])[];
  readonly clouds: readonly (readonly [
    CloudDetails | null,
    (
      | {
          readonly value: {
            readonly provider: string | null;
            readonly region: string | null;
          };
        }
      | { readonly error: string; readonly message: string }
    ),
  ])[];
  readonly registry: readonly Outcome[];
  readonly models: readonly (readonly [string, Outcome | null, Outcome])[];
  readonly rapl: readonly (readonly [
    string,
    readonly string[],
    readonly number[],
  ])[];
  readonly powermetrics: readonly (readonly [string, Value, Value])[];
  readonly rapl_power: readonly number[];
  readonly ram_power: readonly (readonly [number, number])[];
  readonly geojs: readonly (readonly [
    unknown,
    { readonly value: PythonGeo } | { readonly backup: PythonGeo },
  ])[];
  readonly cloud_geography: readonly (readonly [
    string,
    (
      | {
          readonly value: {
            readonly country_name: string;
            readonly country_iso_code: string;
            readonly region: string | null;
          };
        }
      | { readonly error: string; readonly message: string }
    ),
  ])[];
  readonly platforms: readonly (readonly [
    readonly [string, string, string, string, string, string],
    string,
  ])[];
  readonly emissions_data: readonly (readonly [
    DataCase,
    (
      | { readonly value: EmissionsData }
      | { readonly error: string; readonly message: string }
    ),
  ])[];
} = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/codecarbon/expected.json'),
    'utf8',
  ),
);

type PythonGeo = {
  readonly country_iso_code: string;
  readonly country_name: string;
  readonly region: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly country_2letter_iso_code: string | null;
};

// The state of a tracker that _prepare_emissions_data reads, in Python's
// names: energies in kWh, powers in kW.
type DataCase = {
  readonly now: readonly [number, number, number, number, number, number];
  readonly start: number;
  readonly perf: number;
  readonly project: string;
  readonly run_id: string;
  readonly experiment_id: string;
  readonly totals: {
    readonly energy: number;
    readonly cpu_energy: number;
    readonly gpu_energy: number;
    readonly ram_energy: number;
    readonly cpu_power: number;
    readonly gpu_power: number;
    readonly ram_power: number;
  };
  readonly geo: PythonGeo | null;
  readonly cloud: string | null;
  readonly conf: {
    readonly os: string;
    readonly python_version: string;
    readonly codecarbon_version: string;
    readonly cpu_count: number;
    readonly cpu_model: string;
    readonly gpu_count: number | null;
    readonly gpu_model: string | null;
    readonly ram_total_size: number;
    readonly tracking_mode: 'machine' | 'process';
  };
};

function geoOf(python: PythonGeo): GeoMetadata {
  return {
    countryIsoCode: python.country_iso_code,
    countryName: python.country_name,
    region: python.region,
    latitude: python.latitude,
    longitude: python.longitude,
    country2letterIsoCode: python.country_2letter_iso_code,
  };
}

// The JavaScript error of each Python exception.
const ERRORS: Readonly<Record<string, ErrorConstructor>> = {
  ValueError: RangeError,
  KeyError: RangeError,
  AttributeError: TypeError,
  TypeError,
};

function number(value: Value): number {
  return typeof value === 'string' ? Number(value) : (value ?? NaN);
}

function outcome(call: () => number | null): Outcome {
  try {
    return { value: call() };
  } catch (error) {
    assert.ok(Error.isError(error));
    const type = Object.entries(ERRORS).find(
      ([, constructor]) => error.constructor === constructor,
    );
    return { error: type?.[0] ?? error.name, message: error.message };
  }
}

function assertOutcome(actual: Outcome, wanted: Outcome) {
  if ('error' in wanted) {
    assert.ok('error' in actual, `no error: ${JSON.stringify(actual)}`);
    assert.equal(actual.message, wanted.message);
    assert.equal(
      ERRORS[actual.error] ?? actual.error,
      ERRORS[wanted.error] ?? wanted.error,
    );
  } else {
    assert.ok('value' in actual, `an error: ${JSON.stringify(actual)}`);
    assert.equal(
      actual.value,
      wanted.value === null ? null : number(wanted.value),
    );
  }
}

test('each data file has the sha256 of SHA256SUMS, which are those of codecarbon 2.8.4, and each file is listed', () => {
  const folder = join(import.meta.dirname, 'codecarbon/data');
  const listed = readFileSync(join(folder, 'SHA256SUMS'), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [sha256, file] = line.split('  ');
      return [file, sha256];
    });

  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'SHA256SUMS')
    .map((entry) =>
      relative(folder, join(entry.parentPath, entry.name)).replaceAll(sep, '/'),
    )
    .sort()
    .map((file) => [file, hash('sha256', readFileSync(join(folder, file)))]);

  assert.deepEqual(files, listed);
  assert.deepEqual(Object.fromEntries(listed), expected.sha256);
});

test('the CSV tables are the tables that pandas reads', () => {
  assert.deepEqual(
    cpuPowerTable().map((row) => [row.name, row.tdp]),
    expected.cpu_table,
  );
  assert.deepEqual(
    impactTable().map((row) => [row.provider, row.region, row.impact]),
    expected.impact_table,
  );
});

test('the units are those of codecarbon', () => {
  for (const [watts, seconds, kWh] of expected.units
    .energy_from_watts_and_seconds)
    assert.equal(
      energyFromPowerAndTime(powerFromWatts(watts), seconds),
      kWh,
      `${watts} W for ${seconds} s`,
    );
  for (const [microJoules, kWh] of expected.units.from_ujoules)
    assert.equal(energyFromUjoules(microJoules), kWh, `${microJoules} uJ`);
});

test('the emissions of each country and each region of the USA and Canada are those of codecarbon', () => {
  assert.ok(expected.private_infra.length > 213);
  for (const [iso, region, emissions] of expected.private_infra)
    assert.equal(
      privateInfraEmissions(
        expected.kwh,
        geoMetadata({
          countryIsoCode: iso,
          countryName: '',
          region,
          latitude: 0,
          longitude: 0,
          country2letterIsoCode: null,
        }),
      ),
      emissions,
      `${iso} ${region}`,
    );
});

test('the emissions of each GCP region are those of codecarbon, and a region the table lacks throws', () => {
  for (const [region, wanted] of expected.cloud)
    assertOutcome(
      outcome(() => cloudEmissions(expected.kwh, { provider: 'gcp', region })),
      wanted,
    );
});

test('the cloud of each answer of the metadata servers is the cloud of codecarbon', () => {
  for (const [details, wanted] of expected.clouds) {
    if ('error' in wanted) {
      assert.throws(() => cloudMetadataFrom(details), {
        name: ERRORS[wanted.error]?.name,
        message: wanted.message,
      });
      continue;
    }
    const cloud = cloudMetadataFrom(details);
    assert.deepEqual(
      {
        provider: cloud.provider,
        region: cloud.provider === null ? null : cloud.region,
      },
      wanted.value,
      JSON.stringify(details),
    );
  }
});

test('the TDP of each name of the CPU table is the TDP of codecarbon, and a malformed TDP throws', () => {
  const names = cpuPowerTable().map((row) => row.name);
  assert.equal(names.length, expected.registry.length);
  names.forEach((name, index) => {
    const wanted = expected.registry[index];
    assert.ok(wanted !== undefined);
    assertOutcome(
      outcome(() => cpuPowerFromRegistry(name)),
      wanted,
    );
  });
});

test('the TDP and the CPU power of model strings are those of codecarbon', () => {
  for (const [model, registry, watts] of expected.models) {
    if (registry !== null)
      assertOutcome(
        outcome(() => cpuPowerFromRegistry(model)),
        registry,
      );
    assertOutcome(
      outcome(() => new ConstantCpu(tdpOf(model)).totalPower() * 1000),
      watts,
    );
  }
});

test('a RAPL file gives the energy and the power of codecarbon for each reading, also when its counter wraps', async () => {
  await using folder = await new TemporaryFiles().directory('codecarbon-rapl-');
  const energy = join(folder.path, 'energy_uj');
  const maxEnergy = join(folder.path, 'max_energy_range_uj');
  const watts: number[] = [];
  for (const [maxText, [startText, ...readings], kWh] of expected.rapl) {
    writeFileSync(maxEnergy, maxText);
    writeFileSync(energy, startText ?? '');
    const file = new RAPLFile('package-0', energy, maxEnergy);
    file.start();

    const deltas = readings.map((reading) => {
      writeFileSync(energy, reading);
      file.delta(1);
      watts.push(file.power * 1000);
      return file.energyDelta;
    });

    assert.deepEqual(deltas, kWh, `${startText} then ${readings.join(', ')}`);
  }
  assert.deepEqual(watts, expected.rapl_power);
});

test('a powermetrics log gives the mean CPU and GPU power of codecarbon', () => {
  for (const [log, cpu, gpu] of expected.powermetrics)
    assert.deepEqual(
      powermetricsPower(log),
      { cpu: number(cpu), gpu: number(gpu) },
      log,
    );
});

test('the power of RAM is the power of codecarbon for each total memory', () => {
  assert.deepEqual(
    expected.ram_power.map(([gb]) => [gb, ramPower(gb)]),
    expected.ram_power,
  );
});

void parameterized.each(expected.geojs, ([answer, wanted]) =>
  test(`a geojs answer gives the GeoMetadata of codecarbon, or sends it to the backup: ${JSON.stringify(answer)}`, () => {
    if ('backup' in wanted) assert.throws(() => geoFromGeoJsAnswer(answer));
    else assert.deepEqual(geoFromGeoJsAnswer(answer), geoOf(wanted.value));
  }),
);

test('the country name, ISO code and region of each GCP region are those of codecarbon, and a region the table lacks throws', () => {
  assert.ok(expected.cloud_geography.length > 40);
  for (const [region, wanted] of expected.cloud_geography) {
    const cloud = { provider: 'gcp', region } as const;
    if ('error' in wanted)
      assert.throws(() => cloudGeography(cloud), {
        name: 'RangeError',
        message: wanted.message,
      });
    else
      assert.deepEqual(
        cloudGeography(cloud),
        {
          countryName: wanted.value.country_name,
          countryIsoCode: wanted.value.country_iso_code,
          region: wanted.value.region,
        },
        region,
      );
  }
});

void parameterized.each(expected.platforms, ([facts, wanted]) =>
  test(`platform.platform() of ${facts.join(' ')} is ${wanted}`, () => {
    const [system, release, machine, processor, macRelease, libc] = facts;
    assert.equal(
      platformOf({ system, release, machine, processor, macRelease, libc }),
      wanted,
    );
  }),
);

function placeOf(run: DataCase): Place {
  if (run.geo !== null) return { geo: geoOf(run.geo) };
  assert.ok(run.cloud !== null);
  return { cloud: { provider: 'gcp', region: run.cloud } };
}

void parameterized.each(expected.emissions_data, ([run, wanted]) =>
  test(`the EmissionsData of a run is the one of codecarbon's _prepare_emissions_data: ${run.geo?.country_iso_code ?? run.cloud ?? ''}, ${run.perf - run.start} s`, () => {
    const [year, month, day, hours, minutes, seconds] = run.now;
    const build = () =>
      emissionsData({
        now: new Date(year, month - 1, day, hours, minutes, seconds),
        duration: run.perf - run.start,
        projectName: run.project,
        runId: run.run_id,
        experimentId: run.experiment_id,
        totals: {
          energy: run.totals.energy,
          cpuEnergy: run.totals.cpu_energy,
          gpuEnergy: run.totals.gpu_energy,
          ramEnergy: run.totals.ram_energy,
          cpuPower: run.totals.cpu_power,
          gpuPower: run.totals.gpu_power,
          ramPower: run.totals.ram_power,
        },
        place: placeOf(run),
        conf: {
          os: run.conf.os,
          pythonVersion: run.conf.python_version,
          codecarbonVersion: run.conf.codecarbon_version,
          cpuCount: run.conf.cpu_count,
          cpuModel: run.conf.cpu_model,
          gpuCount: run.conf.gpu_count,
          gpuModel: run.conf.gpu_model,
          ramTotalSize: run.conf.ram_total_size,
          trackingMode: run.conf.tracking_mode,
        },
      });
    if ('error' in wanted)
      assert.throws(build, { name: 'RangeError', message: wanted.message });
    else assert.deepEqual(build(), wanted.value);
  }),
);
