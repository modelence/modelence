import type { DehydratedState } from '@tanstack/react-query';
import { getResponseTypeMap, reviveResponseTypes } from '../methods/serialize';

type SerializedQuery = DehydratedState['queries'][number] & {
  dataTypeMap?: Record<string, unknown>;
};

export function serializeQueryState(state: DehydratedState): string {
  const queries = state.queries.map((query): SerializedQuery => {
    const dataTypeMap = getResponseTypeMap(query.state.data);
    return dataTypeMap ? { ...query, dataTypeMap } : query;
  });
  return JSON.stringify({ ...state, queries });
}

export function parseQueryState(json: string): DehydratedState {
  const state: DehydratedState = JSON.parse(json);
  const queries: SerializedQuery[] = state.queries;
  for (const query of queries) {
    if (query.dataTypeMap) {
      query.state.data = reviveResponseTypes(query.state.data, query.dataTypeMap);
    }
  }
  return state;
}
