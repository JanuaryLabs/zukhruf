# All vectors of a collection have one dimension

Superseded in part on 2026-12-17 (#9063) for who makes the table. Each call of the collection first provisions the documents through the database of `@zukhruf/database`, with rows `replace` (root [ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md)).

Superseded in part on 2026-12-02 (#6874) for who makes the table. The host applies `Collection.declaration` with rows `replace`, and the collection only checks it when it opens; the reason for rows `replace` below still holds ([ADR 0008](./0008-the-collection-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-collection-exports.md)).

The similarity of two vectors needs the same dimension. Two models can give different dimensions, for example 768 and 1024. A collection with vectors of two dimensions gives no correct similarity.

Thus an upsert compares the dimension of each new vector with the dimension of one stored vector that the upsert does not replace. When the dimensions differ, the upsert throws the `DimensionMismatchError` of `@zukhruf/vectors`, with the stored dimension as `expected` and the new one as `actual`, and the transaction stores none of its documents. When the upsert replaces all documents, it can change the dimension.

The collection does not store the dimension apart from the vectors. The length of a stored BLOB gives the dimension.

The collection makes its table with `@zukhruf/sqlite-drift`, with `rows: 'replace'`. Each row comes from a document of the caller and the model. When a new release changes the table, the table is made again without rows, and the next upsert of the caller fills it again.

## Consequences

- A vector of a different dimension cannot go into a collection that keeps other vectors.
- A change to a model with a different dimension needs one upsert of all documents.
- After a change to the table, `nearest` and `similarity` throw `UnknownDocumentError` until the caller upserts the documents again.
