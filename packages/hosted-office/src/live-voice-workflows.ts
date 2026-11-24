const workflowDestinations = {
  properties: { label: 'Open Properties', destination: '#properties' },
  prospects: { label: 'Open Prospects', destination: '#properties/prospects' },
  valuations: { label: 'Open Valuations', destination: '#properties/valuations' },
  people: { label: 'Open People', destination: '#people' },
  email: { label: 'Open Email', destination: '#email' },
  calendar: { label: 'Open Calendar', destination: '#calendar' },
  scheduled: { label: 'Open Scheduled tasks', destination: '#scheduled' },
  todo: { label: 'Open To-Do', destination: '#todo' },
  today: { label: 'Open Today', destination: '#today' },
} as const;

export const liveVoiceWorkflows = Object.keys(workflowDestinations) as Array<keyof typeof workflowDestinations>;

export type LiveVoiceHandoff = (typeof workflowDestinations)[keyof typeof workflowDestinations]
  | { label: 'Review to-do'; destination: '#todo'; todoTitle: string }
  | { label: 'Review task in chat'; destination: '#today'; taskPrompt: string };

export function liveVoiceWorkflow(name: keyof typeof workflowDestinations): LiveVoiceHandoff {
  return workflowDestinations[name];
}

export function liveVoiceTodoDraft(value: unknown): string | undefined {
  return singleLine(value, 200);
}

export function liveVoiceTaskDraft(value: unknown): string | undefined {
  return singleLine(value, 1000);
}

function singleLine(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const line = value.trim();
  return line && line.length <= limit ? line : undefined;
}

export function normaliseLiveVoiceHandoff(value: unknown): LiveVoiceHandoff | undefined {
  if (typeof value !== 'object' || value === null || !('destination' in value)) return undefined;
  const workflow = Object.values(workflowDestinations).find(item => item.destination === value.destination);
  if (!workflow) return undefined;
  if ('taskPrompt' in value) {
    if (workflow.destination !== '#today' || 'todoTitle' in value) return undefined;
    const taskPrompt = liveVoiceTaskDraft(value.taskPrompt);
    return taskPrompt === undefined ? undefined : { label: 'Review task in chat', destination: '#today', taskPrompt };
  }
  if (!('todoTitle' in value)) return workflow;
  if (workflow.destination !== '#todo') return undefined;
  const todoTitle = liveVoiceTodoDraft(value.todoTitle);
  return todoTitle === undefined ? undefined : { label: 'Review to-do', destination: '#todo', todoTitle };
}
