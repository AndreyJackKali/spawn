import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// Flue generates a Durable Object binding per agent, but it does not generate
// wrangler migrations: every agent's SQLite class must be named in
// wrangler.jsonc or `wrangler deploy` cannot create its namespace. The class
// name is derived from agentName ('spawn-backroom-v1' ->
// 'FlueSpawnBackroomV1Agent'), matching the classes the workerd fixtures list.
function classNameFor(agentName: string): string {
  const pascal = agentName
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `Flue${pascal}Agent`;
}

test('wrangler migrations cover every agent SQLite class', () => {
  const agentsDir = new URL('../src/agents/', import.meta.url);
  const agentNames = readdirSync(fileURLToPath(agentsDir))
    .filter(name => name.endsWith('.ts'))
    .flatMap(name => {
      const source = readFileSync(fileURLToPath(new URL(name, agentsDir)), 'utf8');
      return [...source.matchAll(/\.agentName = '([^']+)'/g)].map(match => match[1]);
    });
  assert.ok(agentNames.length > 0, 'expected at least one agent');

  const config = JSON.parse(
    readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), 'utf8'),
  ) as { migrations?: { new_sqlite_classes?: string[] }[] };
  const migrated = new Set(
    (config.migrations ?? []).flatMap(migration => migration.new_sqlite_classes ?? []),
  );

  for (const agentName of agentNames) {
    assert.ok(
      migrated.has(classNameFor(agentName)),
      `${classNameFor(agentName)} (${agentName}) is missing from wrangler.jsonc migrations`,
    );
  }
});
