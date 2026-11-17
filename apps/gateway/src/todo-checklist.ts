import { z } from 'zod';

/** New or replaced checklists must have stable, unambiguous item identities. */
export const todoChecklist = z.array(z.object({
  id: z.string().min(1).max(512),
  title: z.string().trim().min(1).max(300),
  done: z.boolean(),
}).strict()).max(100).refine(items => new Set(items.map(item => item.id)).size === items.length, {
  message: 'Checklist item IDs must be unique.',
});
