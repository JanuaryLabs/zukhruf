type AnyErrorClass = abstract new (...args: never[]) => Error;
type NameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : never;
/** One literal name: not string, not a union. */
type OneLiteral<N extends string> = string extends N
  ? false
  : true extends IsUnion<N>
    ? false
    : true;
type Concrete = new (...args: never[]) => unknown;

/**
 * The errors of one package. Keys are '<package>/<name>' (ADR 0002). A
 * package declares one scope with its npm name, and does not export it.
 */
export class ErrorScope<const P extends `@${string}/${string}`> {
  readonly #package: P;

  constructor(pkg: P) {
    this.#package = pkg;
  }

  /**
   * Brands a leaf: a concrete class with one literal `name`, which is its key.
   * Makes `instanceof errorClass` recognize an error of any copy of the
   * package, and an error rebuilt without its constructor.
   */
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends Concrete ? unknown : never) &
      (OneLiteral<NameOf<C>> extends true ? unknown : never),
    name: NoInfer<NameOf<C>>,
  ): void {
    this.#brand(errorClass, name);
  }

  /**
   * Brands a family: an abstract class whose `name` is the union of its
   * leaves' names. Its key is `name`, which is none of its leaves' names.
   */
  brandFamily<const C extends AnyErrorClass, const K extends string>(
    familyClass: C &
      (C extends Concrete ? never : unknown) &
      (string extends NameOf<C> ? never : unknown),
    name: K & (K extends NameOf<C> ? never : unknown),
  ): void {
    this.#brand(familyClass, name);
  }

  // The key is on the prototype, so an error rebuilt without its constructor
  // carries it (ADR 0001); the check holds only for a real error (ADR 0004).
  // A subclass that is not branded inherits this Symbol.hasInstance, and for it
  // the check is the prototype chain, as Temporal's. The scope keeps no names:
  // a module evaluated again ('?copy', hot reload) brands a new class with the
  // same key, which is legal; two classes with one name are a lint error
  // (zukhruf/unique-error-name, ADR 0002).
  #brand(errorClass: AnyErrorClass, name: string): void {
    const marker = Symbol.for(`${this.#package}/${name}`);
    Object.defineProperty(errorClass.prototype, marker, { value: true });
    Object.defineProperty(errorClass, Symbol.hasInstance, {
      value(this: AnyErrorClass, value: unknown): boolean {
        if (this !== errorClass) {
          return Function.prototype[Symbol.hasInstance].call(this, value);
        }
        return Error.isError(value) && Reflect.get(value, marker) === true;
      },
    });
  }
}
