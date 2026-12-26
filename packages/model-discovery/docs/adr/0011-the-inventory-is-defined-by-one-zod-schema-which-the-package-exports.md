# The inventory is defined by one zod schema, which the package exports

Status: Accepted 2026-12-26 (backlog #11054).

Decision-makers: Ezz, who chose "Package exports it" over a schema in the host, and the implementer session of #11054, which decided the rest from the sources and probes below.

A program can print an inventory as JSON, and a program on another machine can read it: agent-plugin's `models` does so over SSH. The package exported `Inventory` as a type only. So the reader had two ways: claim the type of a text that nobody checked, or state the shape a second time.

## Decision

The zod schema `inventory` is the one definition. `Inventory` and the types inside it are inferred from it, and the package exports it.

- **The name is the noun, in lower case, beside the type `Inventory`**, as `walkEvent` and `WalkEvent` of this package are.
- **A key that the schema does not know is dropped.** A later release can add a key, and an older reader still reads the rest.
- **A value outside a closed set is refused**: a `kind`, `format`, `role`, `status`, `claim` or `code`. The types are closed, so a reader has no type for a new one.
- **The keys of the schema are in the order that `ModelInventory` writes them.** zod gives the keys in the order of the schema, so an inventory that is read and printed again is the same JSON.
- **`Problem` is one union by `kind`.** `file-unreadable` has an optional `discoverer`: it is absent when the inventory asked for the file and not a discoverer. `DiscoveryProblem` and `InventoryProblem` keep their shapes.
- **`inventory` itself is a plain `z.object`**, so that a host can extend it or spread its `shape`. The objects and lists inside it are `readonly()`, which freezes what they read.

## Considered Options

- **The host states the shape as its own schema.** Two statements of one shape, which only a type check keeps in step. Ezz refused it.
- **Refuse an unknown key (`z.strictObject`).** Each new key would then break each older reader. The leading formats decide the other way (Confirmation).
- **Keep an unknown key (`z.looseObject`).** The value would hold keys that its type does not name.
- **A union of the two problem types (`z.union`).** zod then says only `Invalid input` at `problems[0]`. It also read a `file-unreadable` with a `discoverer` that is a number as one with none.
- **The names `inventorySchema` and `Inventory` for the schema.** No exported zod schema in the source of zukhruf has the suffix, and one name for a type and a value hides which of them an import takes.
- **A `parseInventory` function.** `inventory.parse` and `inventory.safeParse` are that function.

## Consequences

- A change of the shape is a change of the schema, and the types follow it.
- Two processes with different releases can refuse each other's inventory when one of them knows a new `kind`, `format`, `role` or `status`. The error names the path and the values that the reader knows.
- The fields of the emitted declarations have no comments: TypeScript writes none for an inferred type. The README's API block has them.
- zod is part of the public types.

## Confirmation

- `src/inventory.test.ts`: every kind of problem reads back to the same JSON; nine wrong shapes are refused, each with its path and no value; an unknown key is dropped.
- A real inventory of the devbox (2026-12-26: 8 models, 10 files, 2 problems, 4,159 bytes) was the same JSON after it was read.
- Unknown keys: Terraform's [JSON output format](https://developer.hashicorp.com/terraform/internals/json-format) says "Ignore any object properties with unrecognized names to remain forward-compatible with future minor versions". [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457#section-3.2) says that clients "MUST ignore any such extensions that they don't recognize". [cargo metadata](https://doc.rust-lang.org/cargo/commands/cargo-metadata.html) counts a new field as compatible. It counts a new value of an enum as compatible too; here the types are closed, so the reader refuses it.
- The errors of the two unions, and the dropped `discoverer`, are from a probe of zod 4.6.7.
