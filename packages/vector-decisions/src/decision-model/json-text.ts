import type { JSONValue } from 'ai';

import { dumpsJson, loadsJson } from '@zukhruf/python';

// The text that the reader embeds for a JSON value, as Venn's decisions.text
// writes it (venn/decisions.py:33): a string is itself, and other JSON is
// json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)
// (venn/decisions.py:47) of the value that Venn reads. Venn's client sends
// JSON.stringify's text and the server reads it with json.loads(body)
// (venn/server.py:1188). JSON.stringify writes NaN and the infinities as null,
// so allow_nan=False has nothing to refuse here.
export function jsonText(value: JSONValue): string {
  return typeof value === 'string'
    ? value
    : dumpsJson(loadsJson(JSON.stringify(value)), {
        sortKeys: true,
        ensureAscii: false,
      });
}
