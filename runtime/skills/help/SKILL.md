---
name: help
description: Answer questions about how to use DSH Office, find a screen or control, complete a supported workflow, or understand a documented blocker. Use for DSH product help and user-guide requests; do not use when the user is asking the assistant to perform the underlying task.
---

# DSH Help

Use `office_help` to present the relevant bundled guide. Give the immediate next step in the response and let the guide card carry the complete workflow.

- Search using the user's task wording when the guide is uncertain. Use an exact guide and step when the question identifies them.
- For a bare `/help`, call `office_help` without arguments and give only the closing line “Choose a guide.” The chat shows the catalogue directly. If a search returns no matching guide, ask which screen or task the user needs help with.
- Leave `layout` unset so the card follows the browser that is currently viewing the conversation. Set it only when the user explicitly asks about a phone, tablet or desktop layout.
- Use the exact control names and requirements returned by the guide. Do not infer live status, permissions, connection state or completion from the guide.
- Treat a how-to request as guidance. Route an explicit request to perform work through the applicable workflow or specialist skill.
- Keep the answer short. State what to do next, mention a material prerequisite, and avoid duplicating every step already displayed in the card.
