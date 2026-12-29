/** BSON values (ObjectId, Long, DBRef, ...) and binary data are sent as they are. */
function isBsonValue(value: object): boolean {
  return '_bsontype' in value || ArrayBuffer.isView(value);
}

function getEntries(value: object): Iterable<[unknown, unknown]> {
  // Unlike `Object.entries`, `Array.prototype.entries` includes the holes of a sparse array.
  return Array.isArray(value) || value instanceof Map ? value.entries() : Object.entries(value);
}

function findUndefinedPath(value: unknown, path: string): string | null {
  if (value === undefined) {
    return path;
  }

  if (typeof value !== 'object' || value === null || isBsonValue(value)) {
    return null;
  }

  for (const [key, child] of getEntries(value)) {
    const undefinedPath = findUndefinedPath(child, path ? `${path}.${key}` : String(key));
    if (undefinedPath !== null) {
      return undefinedPath;
    }
  }

  return null;
}

/**
 * The client is connected with `ignoreUndefined`, so the driver drops an undefined value from a
 * filter: `deleteMany({ userId: undefined })` would be sent as `{}` and delete every document.
 * In an array it is sent as null instead, which matches the documents without the field.
 *
 * This is a mistake in the app and not bad input, so it is not a `ValidationError`: methods answer
 * those with a 400 and don't log them, and the developer would not see why the call fails.
 */
export function assertNoUndefinedValues(filter: object): void {
  const path = findUndefinedPath(filter, '');
  if (path !== null) {
    throw new Error(`Expected a filter without undefined values, but '${path}' is undefined`);
  }
}

/**
 * An undefined value is dropped from the conditions inside an update as well:
 * `$pull: { items: { id: undefined } }` would be sent as `$pull: { items: {} }` and remove every
 * object from the array. The other operators, such as `$set`, still leave undefined fields out.
 *
 * `options` are the options of the update, or the bulk write model that contains it.
 */
export function assertNoUndefinedUpdateConditions(update: unknown, options: unknown): void {
  const { $pull, $pullAll } = (update ?? {}) as Record<string, unknown>;
  const { arrayFilters } = (options ?? {}) as Record<string, unknown>;

  for (const [name, conditions] of Object.entries({ $pull, $pullAll, arrayFilters })) {
    const path = conditions === undefined ? null : findUndefinedPath(conditions, name);
    if (path !== null) {
      throw new Error(
        `Expected update conditions without undefined values, but '${path}' is undefined`
      );
    }
  }
}
