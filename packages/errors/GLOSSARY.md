# Glossary of @zukhruf/errors

- **Dual package hazard:** one process loads two copies of one package: two installed versions, the source and the build through an export condition, or two bundles. Each copy has its own class objects, so `instanceof` with the class of one copy is false for an error of the other. Node's documentation names the hazard for a package that ships both CommonJS and ES modules; the same happens with any two copies.
- **Copy:** one loaded module record of a package. Two copies can be the same file loaded under two URLs (`errors.ts` and `errors.ts?copy`).
- **Realm:** one set of JavaScript globals, such as a `vm` context or an iframe. Each realm has its own `Error`, so `instanceof Error` is false for an error of another realm, while `Error.isError` is true.
- **Symbol.for registry:** the global symbol registry. `Symbol.for(key)` gives the same symbol for the same string in every copy and every realm of the process. `Symbol(key)` gives a new symbol at each call.
- **Symbol.hasInstance:** the static method that `x instanceof C` calls on `C`. A class that defines it decides what `instanceof` answers for it. A subclass that defines none inherits the one of its base.
- **[[ErrorData]]:** the internal slot that only a native error constructor sets, also through `Reflect.construct` or `super()`. `Error.isError` checks it. `Object.create(Error.prototype)` has the prototype but not the slot.
- **Scope:** an `ErrorScope`: the errors of one package, declared once in the package with its npm name, and not exported. It keeps no names: two classes with one name in one package are reported by the lint rule `zukhruf/unique-error-name`.
- **Key:** `Symbol.for('<package>/<name>')`, where the package is the scope's name and the name is a leaf's literal `name` or a family's own name. It is the identity of an error class across copies and versions.
- **Brand:** to put the key on the prototype of a class and give the class its `Symbol.hasInstance`; `errors.brand(this, name)` for a leaf, `errors.brandFamily(this, name)` for a family.
- **Leaf:** an error class that is thrown. It is concrete, has no subclasses, has exactly one literal `name`, and its key is that name.
- **Family:** an error class with subclasses. It is `abstract`, so it is never thrown; its `name` is the union of its leaves' names, and its key is its own name, which is none of them. A `catch` tests a family to take every error of its leaves. The word is this package's own: Go and .NET have no term for it.
- **Rebuild:** an error made by @zukhruf/rpc from data, with `Reflect.construct(nativeBase, [message], Class)`, without running the class's constructor.
