import { errors } from './scope.ts';

export class SameError extends Error {
  override readonly name = 'SameError';
  static {
    errors.brand(this, 'SameError');
  }
}
