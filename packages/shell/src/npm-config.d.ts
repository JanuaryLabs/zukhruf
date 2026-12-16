/*
 * nopt and @npmcli/config ship no types. These are the parts npm-exec.ts reads, as
 * nopt 10.0.1 (lib/nopt.js, lib/nopt-lib.js) and @npmcli/config 11.2.1 (lib/index.js,
 * lib/definitions/index.js, lib/type-defs.js) export them.
 */
declare module 'nopt' {
  interface Parsed {
    readonly [key: string]: unknown;
    readonly argv: { readonly remain: readonly string[] };
  }
  interface Options {
    readonly types: Readonly<Record<string, unknown>>;
    readonly shorthands: Readonly<Record<string, readonly string[]>>;
    readonly typeDefs: Readonly<Record<string, unknown>>;
    readonly invalidHandler: () => void;
    readonly unknownHandler: () => void;
    readonly abbrevHandler: (short: string, long: string) => void;
  }
  const nopt: {
    readonly lib: { nopt(args: string[], options: Options): Parsed };
  };
  export default nopt;
}

declare module '@npmcli/config' {
  const Config: {
    getTypesFromDefinitions(definitions: Readonly<Record<string, unknown>>): {
      readonly types: Readonly<Record<string, unknown>>;
    };
  };
  export default Config;
}

declare module '@npmcli/config/lib/definitions/index.js' {
  const definitions: {
    readonly definitions: Readonly<Record<string, { readonly type: unknown }>>;
    readonly shorthands: Readonly<Record<string, readonly string[]>>;
    readonly nerfDarts: readonly string[];
  };
  export default definitions;
}

declare module '@npmcli/config/lib/type-defs.js' {
  const typeDefs: Readonly<Record<string, unknown>>;
  export default typeDefs;
}
