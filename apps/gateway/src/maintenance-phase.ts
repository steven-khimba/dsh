/** Run one independent scheduled maintenance phase without starving the rest. */
export async function runMaintenancePhase(name: string, operation: () => Promise<unknown>, failures: unknown[]): Promise<void> {
  try { await operation(); }
  catch (error) { failures.push(error); console.error(JSON.stringify({ event: 'maintenance_phase_failed', phase: name, category: error instanceof Error ? error.name : 'Unknown' })); }
}
