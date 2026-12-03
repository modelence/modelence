import { APP_SPEC_FILE_NAME, type EnvDeclaration, type ValueEnvDeclaration } from './appSpec';

/*
  One variable as /api/cli/env takes it: a name and a value. Whether it is a
  secret and where it is available come only from modelence.config.json.
*/
export interface EnvVarChange {
  key: string;
  value: string;
}

export interface EnvPushPlan {
  changes: EnvVarChange[];
  skipped: { key: string; reason: string }[];
}

// By own name only: a variable can be called "constructor".
export function findDeclaration(
  declarations: Record<string, EnvDeclaration> | null,
  key: string
): EnvDeclaration | undefined {
  return new Map(Object.entries(declarations ?? {})).get(key);
}

// No config at all usually means the command ran from the wrong folder.
export const NO_CONFIG_MESSAGE = `There is no ${APP_SPEC_FILE_NAME} here to say which variables the app uses.`;

/*
  The declaration of a name a value is given for. Refused when there is
  none: settings come only from modelence.config.json, so a name has to be
  declared there first. A resource supplies its own value.
*/
export function requireDeclaration(
  declarations: Record<string, EnvDeclaration> | null,
  key: string
): ValueEnvDeclaration {
  if (!declarations) {
    throw new Error(NO_CONFIG_MESSAGE);
  }
  const declaration = findDeclaration(declarations, key);
  if (!declaration) {
    throw new Error(`Declare ${key} in ${APP_SPEC_FILE_NAME} first.`);
  }
  if (declaration.type === 'resource') {
    throw new Error(
      `${key} comes from the resource "${declaration.resource}" in ${APP_SPEC_FILE_NAME} and can't be set.`
    );
  }
  return declaration;
}

/*
  What `env push` sends of a local file: the variables modelence.config.json
  declares. Empty values stay behind: in a local file they mean "not filled
  in", and would blank the value the environment has.
*/
export function planEnvPush(
  values: Record<string, string>,
  declarations: Record<string, EnvDeclaration>
): EnvPushPlan {
  const entries = Object.entries(values).map(([key, value]) => ({
    key,
    value,
    reason: skipReason(key, value, findDeclaration(declarations, key)),
  }));
  return {
    changes: entries.flatMap(({ key, value, reason }) => (reason === null ? [{ key, value }] : [])),
    skipped: entries.flatMap(({ key, reason }) => (reason === null ? [] : [{ key, reason }])),
  };
}

function skipReason(
  key: string,
  value: string,
  declaration: EnvDeclaration | undefined
): string | null {
  if (key === 'PORT' || key.startsWith('MODELENCE_')) {
    return 'set by the platform';
  }
  if (declaration?.type === 'resource') {
    return `comes from the resource "${declaration.resource}"`;
  }
  if (!declaration) {
    return `not declared in ${APP_SPEC_FILE_NAME}`;
  }
  return value === '' ? 'empty' : null;
}
