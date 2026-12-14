import assert from 'node:assert/strict';

import type {
  JSONSchema7,
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';
import { injectJsonInstructionIntoMessages } from '@ai-sdk/provider-utils';
import {
  type ModelMessage,
  Output,
  generateText,
  jsonSchema,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import { jsonInstructionMiddleware } from './index.ts';

const SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: { answer: { type: 'string', description: 'The answer.' } },
  required: ['answer'],
  additionalProperties: false,
};

// A model at the provider boundary that answers JSON and records the prompt
// of each call.
function model(): {
  model: MockLanguageModelV4;
  calls: LanguageModelV4CallOptions[];
} {
  const calls: LanguageModelV4CallOptions[] = [];
  const inner = new MockLanguageModelV4({
    doGenerate: async (options) => {
      calls.push(options);
      return {
        content: [{ type: 'text', text: '{"answer":"yes"}' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  return { model: inner, calls };
}

function prompts(calls: LanguageModelV4CallOptions[]): LanguageModelV4Prompt[] {
  return calls.map(({ prompt }) => prompt);
}

const ASK: ModelMessage[] = [{ role: 'user', content: 'Is it?' }];
// The instructions of a call reach the model as its system message.
const BRIEF = { instructions: 'Be brief.' } as const;

void test.each(
  [
    {
      name: 'an object output with no system message gets a system message with the schema',
      instructions: {},
      output: Output.object({ schema: jsonSchema(SCHEMA) }),
      schema: SCHEMA,
    },
    {
      name: 'an object output with a system message gets the schema after its text',
      instructions: BRIEF,
      output: Output.object({ schema: jsonSchema(SCHEMA) }),
      schema: SCHEMA,
    },
    {
      name: 'a JSON output with no schema gets the instruction to answer with JSON',
      instructions: BRIEF,
      output: Output.json(),
      schema: undefined,
    },
  ],
  ({ name, instructions, output, schema }) =>
    test(`jsonInstructionMiddleware: ${name}, in the AI SDK's own words, and keeps the response format`, async () => {
      // Arrange
      const plain = model();
      const instructed = model();
      await generateText({
        model: plain.model,
        messages: ASK,
        output,
        ...instructions,
      });

      // Act
      await generateText({
        model: wrapLanguageModel({
          model: instructed.model,
          middleware: jsonInstructionMiddleware(),
        }),
        messages: ASK,
        output,
        ...instructions,
      });

      // Assert
      const [prompt] = prompts(plain.calls);
      assert.ok(prompt !== undefined);
      assert.deepEqual(prompts(instructed.calls), [
        injectJsonInstructionIntoMessages({
          messages: prompt,
          ...(schema !== undefined && { schema }),
        }),
      ]);
      assert.deepEqual(
        instructed.calls.map(({ responseFormat }) => responseFormat),
        plain.calls.map(({ responseFormat }) => responseFormat),
      );
      const [system] = prompts(instructed.calls)[0] ?? [];
      assert.equal(system?.role, 'system');
      if (schema !== undefined)
        assert.ok(
          typeof system.content === 'string' &&
            system.content.includes(JSON.stringify(schema)),
        );
    }),
);

test('jsonInstructionMiddleware leaves a text call as it is', async () => {
  // Arrange
  const plain = model();
  const instructed = model();
  await generateText({ model: plain.model, messages: ASK, ...BRIEF });

  // Act
  await generateText({
    model: wrapLanguageModel({
      model: instructed.model,
      middleware: jsonInstructionMiddleware(),
    }),
    messages: ASK,
    ...BRIEF,
  });

  // Assert
  assert.deepEqual(prompts(instructed.calls), prompts(plain.calls));
});
