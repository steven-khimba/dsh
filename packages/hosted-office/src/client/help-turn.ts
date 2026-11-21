import type { ConversationMatch, ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { parseHelpResult, type HelpResult } from '../help-catalogue.js';

export const HELP_TURN_KEY = 'dsh-office-help';

interface HelpTurnResult {
  readonly turn: number;
  readonly seq: number;
  readonly result: HelpResult;
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    [HELP_TURN_KEY]: HelpTurnResult;
  }
}

type ConversationEvent = ConversationMatch['event'];

function helpTurnResult(event: ConversationEvent): HelpTurnResult | null {
  if (event.type !== 'tool/result' || event.data.message.isError === true) return null;
  const result = parseHelpResult((event.data.meta as { officeHelp?: unknown } | undefined)?.officeHelp);
  return result ? { turn: event.data.turn, seq: event.seq, result } : null;
}

// Use Harness's replayable Turn data, so tool-trace folding does not hide the guide.
export const helpTurnDefinition: ConversationNodeDefinitionInput<HelpTurnResult | null> = {
  kind: HELP_TURN_KEY,
  match: {
    'tool/result': event => {
      const value = helpTurnResult(event);
      return value ? { id: String(value.turn), role: 'start' } : null;
    },
  },
  start: (_context, { event }) => helpTurnResult(event),
  update: ({ state }, { event }) => helpTurnResult(event) ?? state,
  buildLocationData: ({ state }, scope, previous) => {
    if (scope !== 'turn' || !state) return null;
    if (previous?.value === state) return previous;
    return { kind: 'turn', turn: state.turn, key: HELP_TURN_KEY, value: state };
  },
};
