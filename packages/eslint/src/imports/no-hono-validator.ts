import { importBanRule } from '../authoring/import-ban.ts';

export default importBanRule({
  description:
    'Disallow hono/validator and @hono/zod-validator; request input is validated with validate of @sdk-it/hono/runtime',
  packages: ['hono/validator', '@hono/zod-validator'],
  message:
    'Validate request input with `validate((payload) => ({ … }))` of @sdk-it/hono/runtime. It parses each field with Zod, types `c.var.input`, and @sdk-it/hono reads it to generate the OpenAPI spec and the client; a Hono validator is invisible to both.',
});
