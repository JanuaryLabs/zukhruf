import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

import { removeErrorText } from './index.ts';

test('an exported span holds the text of its error nowhere and keeps the status code and the exception type', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [removeErrorText(), new SimpleSpanProcessor({ exporter })],
  });
  try {
    const marker = 'patient-4711';
    const span = provider.getTracer('test').startSpan('GET /');
    span.recordException(new Error(marker));
    span.setStatus({ code: SpanStatusCode.ERROR, message: marker });

    span.end();
    await provider.forceFlush();

    const exported = exporter
      .getFinishedSpans()
      .map(({ name, attributes, status, events }) => ({
        name,
        attributes,
        status,
        events,
      }));
    assert.partialDeepStrictEqual(exported, [
      {
        status: { code: SpanStatusCode.ERROR },
        events: [{ attributes: { 'exception.type': 'Error' } }],
      },
    ]);
    assert.doesNotMatch(JSON.stringify(exported), new RegExp(marker));
  } finally {
    await provider.shutdown();
  }
});
