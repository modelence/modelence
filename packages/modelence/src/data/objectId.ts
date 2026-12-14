import { ObjectId } from 'mongodb';
import { ValidationError } from '../error';

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/**
 * Also recognizes ObjectIds created by another copy of `bson`, where `instanceof` fails.
 * Client input can't pass: it arrives as JSON, which can't carry the `toHexString` function.
 */
export function isObjectId(value: unknown): value is ObjectId {
  if (value instanceof ObjectId) {
    return true;
  }

  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as { _bsontype?: unknown; toHexString?: unknown };
  return candidate._bsontype === 'ObjectId' && typeof candidate.toHexString === 'function';
}

/**
 * Method arguments come from the client untyped, so an `id` can be anything at runtime.
 * An object must never reach the query: MongoDB would read it as operators.
 *
 * Throws a `ValidationError` (400), since a bad id is almost always client input.
 * The value is left out of the message because error messages are sent to the client.
 */
export function toObjectId(id: string | ObjectId): ObjectId {
  if (typeof id === 'string') {
    if (!OBJECT_ID_HEX.test(id)) {
      throw new ValidationError('Expected an id to be a 24-character hex string');
    }
    return new ObjectId(id);
  }

  if (isObjectId(id)) {
    return id;
  }

  throw new ValidationError('Expected an id to be a string or an ObjectId');
}
