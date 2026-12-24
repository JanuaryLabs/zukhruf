import { z } from 'zod';

import type { DecisionRequest, DecisionService } from '../index.ts';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A float of Venn, also the NaN and the infinities that a reviver gives, which z.number() refuses. */
export const float = z.custom<number>((value) => typeof value === 'number');
export const floats = z.array(float);
export const matrix = z.array(floats);

/** The raw vector of each text that Venn embedded. */
export const raw = z.record(z.string(), floats);

/** An id of a row of an index, or an outcome. */
export const indexValue = z.union([z.string(), z.number()]);

/** The rule of Venn's contract that a case breaks, and its HTTP status. */
export const refusal = { code: z.string(), status: z.number() };

/**
 * A request as the fixture writes it. The type is a claim that some refused
 * requests break on purpose, as a caller from JavaScript can: the type
 * Ranking, a state of several kinds, a vector with text. So the schema checks
 * only that each question is an object, which the tests read, and the service
 * under test checks the rest.
 */
export const request = z.custom<DecisionRequest>(
  (value) =>
    isObject(value) &&
    'state' in value &&
    isObject(value['questions']) &&
    Object.values(value['questions']).every(isObject),
);

/**
 * A question of registerQuestion as the fixture writes it. Some refused ones
 * break the type on purpose, such as one with a threshold, so the schema
 * checks only that it is an object.
 */
export const registrable =
  z.custom<Parameters<DecisionService['registerQuestion']>[0]>(isObject);

const choice = {
  answer: z.string(),
  probabilities: z.record(z.string(), float),
  confidence: float,
  calibrated: z.literal(false),
};
export const rowAnswer = z.strictObject({ ...choice, id: indexValue });

/** An answer of decide: of a Choice or a Noul, a Score, an IndexApply, or a NearestReference. */
export const answer = z.union([
  z.strictObject(choice),
  z.strictObject({
    ...choice,
    expectedScore: float.nullable(),
    scoreConditionedOnNotNone: z.literal(true),
  }),
  z.strictObject({ rows: z.array(rowAnswer), batches: z.number() }),
  z.strictObject({
    ...choice,
    evidenceIds: z.array(indexValue),
    margin: float,
    noneSemantics: z.literal(
      'cannot affirm nearest outcome; not calibrated corpus-wide OOD',
    ),
  }),
]);
export const answers = z.record(z.string(), answer);

/** The vector of a state: one, a row for each text, or none. */
export const stateVector = z.union([floats, matrix]).nullable();

/** The types of question that a calibration has. */
export const calibrationKind = z.enum([
  'Choice',
  'Score',
  'Noul',
  'NearestReference',
]);

/** The rows of registerCalibration, and the temperature that Venn fits to them. */
export const calibration = {
  logits: matrix,
  targets: floats,
  temperature: float,
};
