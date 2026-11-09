// Keep property jobs separate from private Harness workspaces.
if (process.env.OFFICE_RUNTIME_MODE === 'estate') await import('./estate/server.mjs');
else await import('./bridge.mjs');
