# A Collapse checks its field by a constraint of postprocess, so a generic composition holds one

Status: Accepted 2026-12-14 (backlog #8228).

Amended on 2026-12-25 (#10138): `Holding` is now the exported `PassageWithField`, and the `FieldOf` of this ADR is now the exported `PassageField` (cce7da45c).

Amended on 2026-12-25 (#10757): a fusion of heads follows this decision, so a composition generic over its metadata fuses grouped retrievers. `FusionRefusal` read the field and its value type from the passages in conditional types, which TypeScript 7.1.2 defers for a type parameter, and a refusal in one branch of a deferred conditional refuses every head. `FusionItemKind` now asks each head for a `collapse.field` that is a `PassageField` of its passages. For a multi-valued field it asks for metadata that holds one value there: TypeScript checks an item against both branches of a deferred conditional, and there it reads the constraint of the metadata. The key is `Key & keyof` the metadata, not an optional key, because TypeScript does not compare an index signature with an optional property, so a `Record` of lists would fuse. What it costs: inside a generic composition the constraint must give the field a string, a number, a bigint, a boolean, null or undefined, so a field of `unknown` or of an object type does not fuse there, and a required field typed only null, undefined or never, which was refused as a multi-valued one, now fuses: its passages are the one group without a value.

Amended on 2026-12-25 (#10758): a `Filter` has a member for the null of each metadata field and one for the stored fields alone, beside the member for every field, and each comparison keeps one field, so a reader still narrows by it. The last was the only one, a mapped type read at the keys of the stored fields and of the metadata. Where some of those keys are known and the others are of a type parameter, TypeScript 7.1.2 takes only what suits every key at once, so `field` was `never` and no comparison compiled. Now a composition generic over its passages asks whether a metadata field of its constraint is null, and one generic over the metadata compares a stored field with a value. A metadata field of a type parameter takes no value but null, since nothing ties the value to its key there.

Decision-makers: Ezz (go on #8228, 2026-12-14, after checking it is a missing capability and not a misuse), from the probes below.

[ADR 0015](./0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md) checks the field of a `Collapse` twice: the class takes `F extends FieldOf<P>`, and `postprocess` takes only passages that have `F`, as `readonly I[] & (F extends FieldOf<I['passage']> ? unknown : never)`. The second check is the one that matters for a `Collapse` without a type argument: its `P` is `StoredPassage`, whose bag metadata takes any key, so only the passages of the retriever reject `new Collapse({ field: 'metadata.prodcut' })`.

TypeScript defers a conditional type whose operands are type parameters. Inside a class generic over its passage type, such as Meddit's `EvidenceFusion<Q, P extends FusedEvidence, F, K, I extends RankedPassage<P>>` (meddit #8154), the list `[new Collapse<P, 'metadata.doi'>(…)]` of a `PostprocessingRetriever` fails with TS2322: `readonly NoInfer<Rescored<I>>[]` is not assignable to the deferred `'metadata.doi' extends FieldOf<…> ? unknown : never`. The class doc admitted it: a `Collapse` declared no `implements Postprocessor<P>`. A second fact showed up in the probes: on TypeScript 7.0.2, the compiler of this repo, `'metadata.doi'` does not satisfy `keyof FilterFields<P> & string` for a generic `P extends Passage<{ doi?: string }>` (TS2344), because it leaves the keys of a mapped type with an `as` clause unresolved; TypeScript 6.0.2 and 7.1.0-beta resolve them.

Elasticsearch's `collapse` and Solr's collapsing query parser name the field on the query and check it when the query runs; neither has a static check to copy. What TypeScript can check for a type parameter is assignability to a constraint: it compares a generic type by its constraint, where it defers a conditional.

## Decision

`postprocess` takes `I extends RankedPassage<Holding<P, F>>`, where `Holding<P, F>` is `Omit<P, 'metadata'> & { readonly metadata: { readonly [K in <the metadata key of F>]?: unknown } }`, and the class declares `implements Postprocessor<P>`.

- The key is optional, so a key that the passages hold as optional, such as `doi?: string`, passes.
- A metadata type that lacks the key fails, because TypeScript refuses an object that shares no property with a type whose properties are all optional (weak type detection, TypeScript 2.4). The metadata is its own member of the intersection, not `P['metadata'] & {…}`: in that merged form TypeScript skips the check.
- `Omit<P, 'metadata'>` keeps the stored fields of `P`, so a `Collapse` without a type argument still goes only over stored passages.
- `FieldOf<P>` is written as `(keyof P & StoredField) | \`metadata.${keyof P['metadata'] & string}\``, the keys of `FilterFields<P>`as a union, so TypeScript 7.0 reads a key of a generic`P` from its constraint.

## Considered Options

- **The field checked on the class type arguments only (probe c.ts of #8228).** It lost: a `Collapse` without a type argument has the bag `StoredPassage` as `P`, so `new Collapse({ field: 'metadata.prodcut' })` over a typed engine would compile, the promise of the README and of `untypedLacking` in type-tests.
- **The conditional guard kept, with `P` defaulted to a marker that turns it on.** It lost: a test of `P` is a conditional on a type parameter inside the generic class, deferred in the same way.
- **The metadata check merged into `P`, `RankedPassage<P & Passage<{ [K]?: unknown }>>`.** It lost: TypeScript checks the merged metadata `M & { key?: unknown }` without weak type detection, so the lacking key compiled (probe b.ts, first form).
- **A bump to TypeScript 7.1 for the generic `FieldOf`.** Not taken here: an install is outside the change, and 7.1 is a beta. The union form is the same set of keys on every version.

## Consequences

A composition generic over its passage type holds `new Collapse<P, 'metadata.doi'>(…)`, and a key that no metadata of `P` has (`'metadata.dio'` under `P extends Passage<{ doi?: string }>`) fails with TS2344. Every check of type-tests stays: a misspelt key fails for a `Collapse` without a type argument over a typed engine and for `new Collapse<Passage<Label>>(…)`, and a `Collapse` without a type argument fails over a live retriever. The runtime does not change.

What it costs:

- Weak type detection needs a metadata type with at least one property. Over passages whose metadata is `{}`, a `Collapse` without a type argument takes any key (`StoredPassage<{}>` with `'metadata.x'` compiles; before, it failed). `new Collapse<StoredPassage<{}>>(…)` still rejects it in the constructor.
- Inside a generic composition, a `Collapse` without a type argument checks its key against the constraint of `P` no more: under `P extends StoredPassage<{ doi?: string }>`, `new Collapse({ field: 'metadata.dio' })` compiles, since a `P` may have that key. Before, every such `Collapse`, a right key included, failed.

ADR 0015 describes the conditional guard; it gets a status paragraph that points here.

## Confirmation

- `src/published-types.test.ts` compiles type-tests against the built declarations and gets exactly the 104 marked errors, with the generic `CitedFusion` (a `FusionRetriever` under a `PostprocessingRetriever` with `new Collapse<P, 'metadata.doi'>`) among the lines that compile, and `untypedLacking`, `byTypo`, `liveNoSource`, `directLacking` and `ignoreNulls` still failing.
- The probes of #8228 under TypeScript 7.0.2, 6.0.2 and 7.1.0-beta: Meddit's `EvidenceFusion` (probe a.ts) compiles against the changed source once its own `fusion: options.fusion` passes no `undefined` under `exactOptionalPropertyTypes`; before, the `Collapse` line failed with TS2322 on all three.
