import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- This test intentionally exercises the JavaScript CLI module directly.
import { bootstrapCli } from '../scripts/bootstrap.mjs';
import { schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { database } from './helpers.js';

const emptyMetadata = JSON.stringify([{ success: true, results: [] }]);
const schema = readFileSync('db/schema.sql', 'utf8');
const canonical = database();
canonical.raw.exec(schema);
const canonicalMetadata = JSON.stringify([{
  success: true,
  results: canonical.raw.prepare(schemaMetadataQuery).all(),
}]);

const configure = async (_environment: string, path?: string) => ({
  settings: { databaseName: 'fixture-database' },
  config: {},
  path: path ?? '.wrangler.fixture.json',
});

describe('remote database bootstrap command boundary', () => {
  it.each([
    ['invalid JSON', 'not-json'],
    ['empty result', '[]'],
    ['error object', JSON.stringify({ error: 'denied' })],
    ['unsuccessful tuple', JSON.stringify([{ success: false, results: [] }])],
    ['malformed row', JSON.stringify([{ success: true, results: [{ kind: 'table' }] }])],
  ])('fails closed on %s and never invokes the schema file', async (_label, stdout) => {
    const run = vi.fn((_args: string[]) => ({ stdout }));
    const output = vi.fn();
    const reportError = vi.fn();

    const exitCode = await bootstrapCli(
      ['--init-database', 'staging'],
      { run: run as any, configure: configure as any, output },
      reportError,
    );

    expect(exitCode).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.flatMap(call => call[0])).not.toContain('--file');
    expect(output).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('Could not verify the target D1 schema'));
  });

  it('fails closed on a non-zero Wrangler result and never invokes the schema file', async () => {
    const run = vi.fn((_args: string[]) => { throw new Error('Command failed: wrangler (1)'); });
    const output = vi.fn();
    const reportError = vi.fn();

    const exitCode = await bootstrapCli(
      ['--init-database', 'production'],
      { run: run as any, configure: configure as any, output },
      reportError,
    );

    expect(exitCode).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.flatMap(call => call[0])).not.toContain('--file');
    expect(output).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('Could not verify the target D1 schema'));
  });

  it('refuses an existing application object before invoking the schema file', async () => {
    const existing = database();
    existing.raw.exec('CREATE TABLE organisations (id TEXT PRIMARY KEY)');
    const run = vi.fn((_args: string[]) => ({ stdout: JSON.stringify([{
      success: true,
      results: existing.raw.prepare(schemaMetadataQuery).all(),
    }]) }));
    const output = vi.fn();
    const reportError = vi.fn();

    const exitCode = await bootstrapCli(
      ['--init-database', 'production'],
      { run: run as any, configure: configure as any, output },
      reportError,
    );

    expect(exitCode).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.flatMap(call => call[0])).not.toContain('--file');
    expect(output).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('Existing objects: table organisations'));
  });

  it('queries, imports and post-verifies in order before reporting success', async () => {
    const responses = [{ stdout: emptyMetadata }, { stdout: '' }, { stdout: canonicalMetadata }];
    const run = vi.fn((_args: string[]) => responses.shift());
    const output = vi.fn();
    const reportError = vi.fn();

    const exitCode = await bootstrapCli(
      ['--init-database', 'staging'],
      { run: run as any, configure: configure as any, output },
      reportError,
    );

    expect(exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[0]![0]).toContain('--command');
    expect(run.mock.calls[1]![0]).toEqual(expect.arrayContaining(['--file', 'db/schema.sql']));
    expect(run.mock.calls[2]![0]).toContain('--command');
    expect(output).toHaveBeenCalledWith('Initialised and verified fresh D1 database fixture-database from db/schema.sql.');
    expect(reportError).not.toHaveBeenCalled();
  });

  it('reports a completed import with failed verification without claiming success', async () => {
    const responses = [{ stdout: emptyMetadata }, { stdout: '' }, { stdout: emptyMetadata }];
    const run = vi.fn((_args: string[]) => responses.shift());
    const output = vi.fn();
    const reportError = vi.fn();

    const exitCode = await bootstrapCli(
      ['--init-database', 'staging'],
      { run: run as any, configure: configure as any, output },
      reportError,
    );

    expect(exitCode).toBe(1);
    expect(run).toHaveBeenCalledTimes(3);
    expect(output).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('D1 schema import completed, but post-import verification failed. Do not rerun db:init'));
  });
});
