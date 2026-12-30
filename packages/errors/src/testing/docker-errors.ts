// The errors module of a package that brands a tree, as the README's family
// example. A test imports it a second time under another URL to load a second
// copy of the package, with classes and a scope of its own.
import { ErrorScope } from '../index.ts';

const errors = new ErrorScope('@zukhruf/docker');
type EngineName = 'EngineRequestError' | 'ContainerNotFoundError';

export abstract class DockerError extends Error {
  abstract override readonly name: 'ConnectionFailedError' | EngineName;
  static {
    errors.brandFamily(this, 'DockerError');
  }
}
export class ConnectionFailedError extends DockerError {
  override readonly name = 'ConnectionFailedError';
  static {
    errors.brand(this, 'ConnectionFailedError');
  }
  constructor() {
    super('The engine does not answer');
  }
}
export abstract class DockerEngineError extends DockerError {
  abstract override readonly name: EngineName;
  static {
    errors.brandFamily(this, 'DockerEngineError');
  }
}
export class EngineRequestError extends DockerEngineError {
  override readonly name = 'EngineRequestError';
  static {
    errors.brand(this, 'EngineRequestError');
  }
  constructor() {
    super('The engine refused the request');
  }
}
export class ContainerNotFoundError extends DockerEngineError {
  override readonly name = 'ContainerNotFoundError';
  static {
    errors.brand(this, 'ContainerNotFoundError');
  }
  constructor() {
    super('The engine has no container web');
  }
}
