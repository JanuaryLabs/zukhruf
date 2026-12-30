import { errors } from './scope.ts';

export class ReloadedError extends Error {
  override readonly name = 'ReloadedError';
  static {
    errors.brand(this, 'ReloadedError');
  }
  constructor() {
    super('The module was evaluated again');
  }
}
