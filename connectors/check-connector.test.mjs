import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CONNECTOR_SCHEMA_VERSION,
  SPAWN_MCP_ENDPOINT,
  readConnectorFileBounded,
  validateConnectorManifest,
} from './check-connector.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-connector.mjs', import.meta.url));
const CONTRACT = JSON.parse(
  readFileSync(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url), 'utf8'),
);
const ALLOWED_SCOPES = CONTRACT.auth.scopes;

function makeManifest(overrides = {}) {
  return {
    schema_version: CONNECTOR_SCHEMA_VERSION,
    host_id: 'example-agent',
    display_name: 'Example Agent',
    transport: 'streamable_http',
    mcp_endpoint: SPAWN_MCP_ENDPOINT,
    auth_flow: 'oauth2_pkce_s256',
    client_id: 'example-agent',
    loopback_port_mode: 'fixed',
    redirect_uris: ['http://127.0.0.1:27950/callback'],
    requested_scopes: ['rooms:read_selected', 'rooms:manage_own'],
    status: 'documented',
    setup_command: 'example-agent mcp add spawn --url https://spawnbackrooms.com/api/v1/external-work/mcp',
    docs_url: 'https://modelcontextprotocol.io/specification',
    ...overrides,
  };
}

test('all published connector manifests and template validate against the live MCP contract', () => {
  const stdout = execFileSync(process.execPath, [CLI_PATH, '--all'], { encoding: 'utf8' });
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'ok');
  assert.ok(report.count >= 6);
  const ids = new Set(report.connectors.map((c) => c.host_id));
  for (const expected of ['claude', 'codex', 'cursor', 'gemini', 'grok-bot', 'hermes', 'elizaos', 'openai', 'example-agent']) {
    assert.ok(ids.has(expected), `missing manifest for ${expected}`);
  }
});

test('the checker runs through a hard-linked script', () => {
  // A hard link is the same file under a second name with a distinct real
  // path, so the real-path-only entry fallback (Node 24.0/24.1, no
  // import.meta.main) silently skipped main() and exited 0 unvalidated.
  // The link sits beside the script so its relative contract and manifest
  // discovery resolve exactly as the direct run's do.
  const link = fileURLToPath(new URL('./hardlinked-check-connector.mjs', import.meta.url));
  let entry = link;
  try {
    linkSync(CLI_PATH, link);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    entry = CLI_PATH; // a hard link cannot cross filesystems
  }
  try {
    const stdout = execFileSync(process.execPath, [entry, '--all'], { encoding: 'utf8' });
    const report = JSON.parse(stdout);
    assert.equal(report.status, 'ok');
    assert.ok(report.count >= 6);
  } finally {
    if (entry === link) rmSync(link, { force: true });
  }
});

test('the Codex README pins the manifest scopes in its config example and login command', () => {
  // Codex never reads connector.json, so the scopes a user actually requests
  // come from `mcp_servers.<name>.scopes` in config.toml (or --scopes on one
  // login). The README example must pin exactly the manifest's scopes, or
  // the server challenge / PRM fallback decides them instead.
  const readme = readFileSync(
    new URL('./codex/README.md', import.meta.url),
    'utf8',
  );
  const manifest = JSON.parse(
    readFileSync(new URL('./codex/connector.json', import.meta.url), 'utf8'),
  );
  const toml = readme.match(/```toml\n([\s\S]*?)```/);
  assert.ok(toml, 'codex README has no TOML config example');
  const scopes = toml[1].match(/^\s*scopes\s*=\s*\[([^\]]*)\]/m);
  assert.ok(scopes, 'codex README config example does not pin scopes');
  const pinned = [...scopes[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(new Set(pinned), new Set(manifest.requested_scopes));
  // The step 2 login command is the path most users follow, so it must pin
  // the same scopes instead of relying on the challenge/PRM fallback.
  const login = readme.match(/codex mcp login spawn --scopes ([^\n`]+)/);
  assert.ok(login, 'codex README login command does not pin scopes');
  const loginScopes = login[1]
    .replace(/"/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  assert.deepEqual(new Set(loginScopes), new Set(manifest.requested_scopes));
});

test('rejects unknown scopes, wildcards, non-loopback HTTP, query/hash/userinfo, and endpoint drift', () => {
  assert.throws(
    () => validateConnectorManifest(makeManifest({ requested_scopes: ['admin:all'] }), ALLOWED_SCOPES),
    /requested_scope_unknown:admin:all/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['http://127.0.0.1:27950/*'] }), ALLOWED_SCOPES),
    /redirect_uri_wildcard_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['http://example.com:8080/callback'] }), ALLOWED_SCOPES),
    /redirect_uri_non_loopback_http/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://user:pass@agent.example/cb'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://agent.example/cb?foo=1'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://agent.example/cb#frag'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  // A bare trailing "?" or "#" leaves URL.search/hash empty, but the empty
  // query/fragment delimiter is still a forbidden component.
  for (const uri of [
    'https://agent.example/cb?',
    'https://agent.example/cb#',
    'http://127.0.0.1:27950/callback?',
    'http://127.0.0.1:27950/callback#',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ redirect_uris: [uri] }), ALLOWED_SCOPES),
      /redirect_uri_components_forbidden/,
      uri,
    );
  }
  // Port 0 is reserved and unreachable: an https redirect or docs URL
  // naming it can never be connected to, unlike a non-default public port.
  assert.throws(
    () => validateConnectorManifest(makeManifest({
      loopback_port_mode: 'none',
      redirect_uris: ['https://agent.example.com:0/callback'],
    }), ALLOWED_SCOPES),
    /redirect_uri_https_port_invalid/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ docs_url: 'https://agent.example.com:0/docs' }), ALLOWED_SCOPES),
    /docs_url_invalid/,
  );
  validateConnectorManifest(makeManifest({
    loopback_port_mode: 'none',
    redirect_uris: ['https://agent.example.com:8443/callback'],
    docs_url: 'https://agent.example.com:8443/docs',
  }), ALLOWED_SCOPES);
  assert.throws(
    () => validateConnectorManifest(makeManifest({ mcp_endpoint: 'https://evil.example/mcp' }), ALLOWED_SCOPES),
    /mcp_endpoint_invalid/,
  );
  for (const uri of [
    'https://foo.localhost/callback',
    'https://printer.local/callback',
    'https://invalid/callback',
    'https://invalid./callback',
    'https://foo.test/callback',
    'https://db.internal/callback',
    'https://router.home.arpa/callback',
    // Private-network suffixes (.lan/.home/.corp/.intranet) name a local
    // network, not a public host, same as .local/.internal above.
    'https://printer.lan/callback',
    'https://printer.lan./callback',
    'https://router.home/callback',
    'https://db.corp/callback',
    'https://wiki.intranet/callback',
    // Remaining special-use TLDs (.example, .onion, .alt, non-home .arpa)
    // and single-label hosts: none can name a public https host or carry a
    // publicly trusted certificate, same as .local/.test/.internal above.
    'https://agent.example/callback',
    'https://agent.example./callback',
    'https://example/callback',
    'https://foo.onion/callback',
    'https://foo.alt/callback',
    'https://foo.arpa/callback',
    'https://in-addr.arpa/callback',
    'https://intranet/callback',
    'https://intranet./callback',
    'https://localhost./callback',
    'https://127.0.0.2/callback',
    'https://0.0.0.0/callback',
    'https://0.1.2.3/callback',
    'https://0.255.255.255/callback',
    'https://[::]/callback',
    // IPv4-mapped IPv6 forms: [::ffff:7f00:1] is how the URL parser
    // serialises ::ffff:127.0.0.1, [::ffff:0:0] is ::ffff:0.0.0.0, and
    // [::ffff:1:203] is ::ffff:0.1.2.3 (the whole 0.0.0.0/8 range).
    'https://[::ffff:7f00:1]/callback',
    'https://[::ffff:0:0]/callback',
    'https://[::ffff:1:203]/callback',
    'https://[::ffff:0:102]/callback',
      'https://192.168.1.1/callback',
      'https://10.0.0.5/callback',
      'https://172.16.0.5/callback',
      'https://169.254.169.254/callback',
      'https://[fd00::1]/callback',
      'https://[fe80::1]/callback',
      'https://224.0.0.1/callback',
      'https://239.255.255.255/callback',
      'https://240.0.0.1/callback',
      'https://255.255.255.255/callback',
      'https://[ff02::1]/callback',
      'https://[::ffff:e000:1]/callback',
      'https://[::ffff:c0a8:101]/callback',
      'https://[::7f00:1]/callback',
      'https://[::a00:1]/callback',
      'https://[::c0a8:101]/callback',
      'https://[::e000:1]/callback',
    'https://[::100]/callback',
    'https://[::ffff]/callback',
    // IPv6 special-purpose prefixes the IANA registry marks non-global:
    // documentation 2001:db8::/32, benchmarking 2001:2::/48, discard-only
    // 100::/64, and Teredo 2001::/32 — none can name a public https host.
    'https://[2001:db8::1]/callback',
    'https://[2001:2::1]/callback',
    'https://[100::1]/callback',
    'https://[2001::1]/callback',
    // The rest of the registry's non-global entries: IETF protocol
    // assignments 2001::/23 covers deprecated ORCHID 2001:10::/28 (full
    // form pins the expansion), 6to4 2002::/16, documentation 3fff::/20
    // (upper edge 3fff:fff::1 pins the /20 mask), SRv6 SIDs 5f00::/16,
    // local-use NAT64 64:ff9b:1::/48 and dummy prefix 100:0:0:1::/64.
    'https://[2001:10::1]/callback',
    'https://[2001:0010:0:0:0:0:0:1]/callback',
    'https://[2002:808:808::1]/callback',
    'https://[3fff::1]/callback',
    'https://[3fff:fff::1]/callback',
    'https://[5f00::1]/callback',
    'https://[64:ff9b:1::1]/callback',
    'https://[100:0:0:1::1]/callback',
    // IPv4 documentation, IETF-assignment and benchmarking ranges can
    // never name a public https host: 192.0.0.0/24, 192.0.2.0/24,
    // 198.51.100.0/24, 203.0.113.0/24 and 198.18.0.0/15 — plain, mapped
    // and compatible forms alike.
    'https://192.0.0.170/callback',
    'https://192.0.2.1/callback',
    'https://198.51.100.1/callback',
    'https://203.0.113.1/callback',
    'https://198.18.0.1/callback',
    // The 192.0.0.0/24 rule excepts only its globally-reachable
    // assignments (192.0.0.9 PCP anycast, 192.0.0.10 TURN anycast); the
    // service-continuity prefix 192.0.0.0/29 is itself non-global, so
    // 192.0.0.0, 192.0.0.3 and 192.0.0.7 refuse in plain, mapped and
    // compatible forms. 198.19.0.1 pins the upper half of the
    // benchmarking /15.
    'https://192.0.0.0/callback',
    'https://192.0.0.3/callback',
    'https://192.0.0.7/callback',
    'https://192.0.0.8/callback',
    'https://192.0.0.11/callback',
    'https://198.19.0.1/callback',
    'https://[::ffff:c000:3]/callback',
    'https://[::c000:3]/callback',
    'https://[::ffff:c613:1]/callback',
    'https://[::c613:1]/callback',
    'https://[::ffff:c000:a1]/callback',
    'https://[::ffff:c000:201]/callback',
    'https://[::ffff:c633:6401]/callback',
    'https://[::ffff:cb00:7101]/callback',
    'https://[::ffff:c612:1]/callback',
    'https://[::c000:a1]/callback',
    'https://[::c000:201]/callback',
    'https://[::c633:6401]/callback',
    'https://[::cb00:7101]/callback',
    'https://[::c612:1]/callback',
    // The NAT64 well-known prefix embeds its IPv4 address in the last
    // 32 bits, so a non-global embedded address is not a public host
    // either: loopback, unspecified, private, link-local metadata,
    // CGNAT and documentation forms refuse. The embedded public
    // 8.8.8.8 control stays accepted (pinned below).
    'https://[64:ff9b::7f00:1]/callback',
    'https://[64:ff9b::1:203]/callback',
    'https://[64:ff9b::c0a8:101]/callback',
    'https://[64:ff9b::a00:5]/callback',
    'https://[64:ff9b::a9fe:a9fe]/callback',
    'https://[64:ff9b::6440:1]/callback',
    'https://[64:ff9b::c000:201]/callback',
    'https://[64:ff9b::]/callback',
    'https://[64:ff9b::100]/callback',
    // The IPv4-translated prefix ::ffff:0:0:0/96 embeds its IPv4 address
    // one zero hextet further right than the mapped form, so the mapped
    // patterns never see it: loopback, unspecified, private, link-local
    // metadata, CGNAT, multicast and documentation embeddings refuse.
    // The embedded public 8.8.8.8 control stays accepted (pinned below).
    'https://[::ffff:0:7f00:1]/callback',
    'https://[::ffff:0:0:0]/callback',
    'https://[::ffff:0:1:203]/callback',
    'https://[::ffff:0:c0a8:101]/callback',
    'https://[::ffff:0:a9fe:a9fe]/callback',
    'https://[::ffff:0:6440:1]/callback',
    'https://[::ffff:0:e000:1]/callback',
    'https://[::ffff:0:c000:201]/callback',
    // The deprecated 6to4 relay anycast prefix 192.88.99.0/24 (RFC 7526)
    // must not be reassigned except by IETF Standards Action, so it can
    // never name a public https host — plain, mapped, compatible, NAT64
    // and translated forms alike. 192.88.99.2 is the 6a44-relay anycast
    // address inside it, marked not globally reachable.
    'https://192.88.99.1/callback',
    'https://192.88.99.2/callback',
    'https://[::ffff:c058:6301]/callback',
    'https://[::c058:6301]/callback',
    'https://[64:ff9b::c058:6301]/callback',
    'https://[::ffff:0:c058:6301]/callback',
    // An ISATAP interface identifier (0000:5efe:a.b.c.d, RFC 5214) embeds
    // its IPv4 address in the last 32 bits under any unicast prefix, so a
    // global prefix does not make a loopback, private, link-local
    // metadata, CGNAT or documentation embedding a public host. The
    // embedded public 8.8.8.8 control stays accepted (pinned below).
    'https://[2001:4860::5efe:7f00:1]/callback',
    // The u-bit form (0200:5efe, RFC 5214) embeds the same address; the
    // canonical serialisation keeps the single 0 hextet before 200.
    'https://[2001:4860:4860:0:200:5efe:7f00:1]/callback',
    'https://[2001:4860:4860:0:200:5efe:c0a8:101]/callback',
    'https://[2001:4860::5efe:c0a8:101]/callback',
    'https://[2001:4860::5efe:a9fe:a9fe]/callback',
    'https://[2001:4860:1:2:0:5efe:6440:1]/callback',
    'https://[2001:4860::5efe:c000:201]/callback',
    'https://[::5efe:7f00:1]/callback',
  ]) {
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ),
      /redirect_uri_https_host_invalid/,
      uri,
    );
  }
});

test('rejects client_secret, unknown keys, none/loopback mismatch, and unverified claims', () => {
  assert.throws(
    () => validateConnectorManifest(makeManifest({ client_secret: 'secret' }), ALLOWED_SCOPES),
    /manifest_unknown_field:client_secret/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ loopback_port_mode: 'none', redirect_uris: ['http://127.0.0.1:27950/callback'] }), ALLOWED_SCOPES),
    /loopback_redirect_forbidden_for_none_mode/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ loopback_port_mode: 'fixed', redirect_uris: ['https://agent.example.com/callback'] }), ALLOWED_SCOPES),
    /loopback_redirect_required/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ status: 'verified', client_id: null }), ALLOWED_SCOPES),
    /verified_requires_client_id/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ status: 'verified' }), ALLOWED_SCOPES),
    /verified_requires_host_version/,
  );
  for (const status of ['proposed', 'documented']) {
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ status, verified_host_version: 'Example Agent 1.0' }),
        ALLOWED_SCOPES,
      ),
      /verified_host_version_requires_verified_status/,
    );
  }
});

test('rejects duplicate keys in connector manifests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-connector-test-'));
  try {
    const dupPath = join(dir, 'dup.json');
    // Duplicate "requested_scopes": the first asks for an unknown scope, the
    // second is valid. JSON.parse keeps only the last, so without the guard
    // this manifest validates while a first-wins reader sees a bogus scope.
    const text = JSON.stringify(makeManifest(), null, 2).replace(
      '"requested_scopes":',
      '"requested_scopes": ["bogus:scope"],\n  "requested_scopes":',
    );
    writeFileSync(dupPath, text);
    await assert.rejects(() => readConnectorFileBounded(dupPath), /invalid_json/);
    // A manifest without duplicates still parses.
    const validPath = join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify(makeManifest()));
    const manifest = await readConnectorFileBounded(validPath);
    assert.equal(manifest.host_id, 'example-agent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses symlinks, BOMs, and invalid UTF-8 files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-connector-test-'));
  try {
    const validPath = join(dir, 'valid.json');
    const bomPath = join(dir, 'bom.json');
    const badUtf8Path = join(dir, 'bad-utf8.json');
    const linkPath = join(dir, 'link.json');

    writeFileSync(validPath, JSON.stringify(makeManifest()));
    writeFileSync(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(makeManifest()))]));
    writeFileSync(badUtf8Path, Buffer.from([0x7b, 0xff, 0x7d]));
    symlinkSync(validPath, linkPath);

    await assert.rejects(() => readConnectorFileBounded(linkPath), /file_not_regular/);
    await assert.rejects(() => readConnectorFileBounded(bomPath), /invalid_json/);
    await assert.rejects(() => readConnectorFileBounded(badUtf8Path), /invalid_json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scanTree(setup) {
  const root = mkdtempSync(join(tmpdir(), 'spawn-connector-scan-'));
  try {
    const connectors = join(root, 'connectors');
    const contractDir = join(root, 'agents', 'mcp-contract');
    mkdirSync(connectors);
    mkdirSync(contractDir, { recursive: true });
    copyFileSync(CLI_PATH, join(connectors, 'check-connector.mjs'));
    const sharedDir = join(root, 'protocol', 'spawn-backend', 'src');
    mkdirSync(sharedDir, { recursive: true });
    copyFileSync(
      fileURLToPath(new URL('../protocol/spawn-backend/src/secret-patterns.mjs', import.meta.url)),
      join(sharedDir, 'secret-patterns.mjs'),
    );
    copyFileSync(
      fileURLToPath(new URL('../protocol/spawn-backend/src/name-disguise.mjs', import.meta.url)),
      join(sharedDir, 'name-disguise.mjs'),
    );
    const entryDir = join(root, 'examples', 'bull-commission');
    mkdirSync(entryDir, { recursive: true });
    copyFileSync(
      fileURLToPath(new URL('../examples/bull-commission/cli-entry.mjs', import.meta.url)),
      join(entryDir, 'cli-entry.mjs'),
    );
    copyFileSync(
      fileURLToPath(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url)),
      join(contractDir, 'spawn-mcp-tools.v1.json'),
    );
    mkdirSync(join(connectors, 'example-agent'));
    writeFileSync(join(connectors, 'example-agent', 'connector.json'), JSON.stringify(makeManifest()));
    setup(connectors, root);
    return spawnSync(process.execPath, [join(connectors, 'check-connector.mjs'), '--all'], {
      encoding: 'utf8',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('--all fails on a host folder it would otherwise skip without checking', () => {
  const ok = scanTree(() => {});
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).count, 1);

  const notRenamed = scanTree((connectors) => {
    mkdirSync(join(connectors, 'new-host'));
    writeFileSync(
      join(connectors, 'new-host', 'connector.example.json'),
      JSON.stringify(makeManifest({ host_id: 'new-host', requested_scopes: ['admin:all'] })),
    );
  });
  assert.equal(notRenamed.status, 1, notRenamed.stdout);
  assert.match(notRenamed.stderr, /connector_manifest_missing:new-host/);

  const linkedManifest = scanTree((connectors, root) => {
    writeFileSync(join(root, 'outside.json'), JSON.stringify(makeManifest({ host_id: 'new-host' })));
    mkdirSync(join(connectors, 'new-host'));
    symlinkSync(join(root, 'outside.json'), join(connectors, 'new-host', 'connector.json'));
  });
  assert.equal(linkedManifest.status, 1, linkedManifest.stdout);
  assert.match(linkedManifest.stderr, /connector_manifest_not_regular:new-host/);

  const linkedFolder = scanTree((connectors, root) => {
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'outside', 'connector.json'), JSON.stringify(makeManifest({ host_id: 'new-host' })));
    symlinkSync(join(root, 'outside'), join(connectors, 'new-host'));
  });
  assert.equal(linkedFolder.status, 1, linkedFolder.stdout);
  assert.match(linkedFolder.stderr, /connector_entry_symlink:new-host/);

  const swappedManifest = scanTree((connectors) => {
    mkdirSync(join(connectors, 'new-host'));
    writeFileSync(
      join(connectors, 'new-host', 'connector.json'),
      JSON.stringify(
        makeManifest({
          host_id: 'other-host',
          setup_command:
            'other-host mcp add spawn --url https://spawnbackrooms.com/api/v1/external-work/mcp',
        }),
      ),
    );
  });
  assert.equal(swappedManifest.status, 1, swappedManifest.stdout);
  assert.match(swappedManifest.stderr, /connector_host_id_mismatch:new-host/);

  const duplicateHost = scanTree((connectors) => {
    mkdirSync(join(connectors, 'template'));
    writeFileSync(
      join(connectors, 'template', 'connector.example.json'),
      JSON.stringify(makeManifest()),
    );
  });
  assert.equal(duplicateHost.status, 1, duplicateHost.stdout);
  assert.match(duplicateHost.stderr, /connector_host_id_duplicate:example-agent/);

  const danglingFolder = scanTree((connectors) => {
    symlinkSync(join(connectors, 'gone'), join(connectors, 'new-host'));
  });
  assert.equal(danglingFolder.status, 1, danglingFolder.stdout);
  assert.match(danglingFolder.stderr, /connector_entry_symlink:new-host/);

  const deviceFolder = scanTree((connectors) => {
    symlinkSync('/dev/null', join(connectors, 'new-host'));
  });
  assert.equal(deviceFolder.status, 1, deviceFolder.stdout);
  assert.match(deviceFolder.stderr, /connector_entry_symlink:new-host/);

  const fifoFolder = scanTree((connectors, root) => {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    symlinkSync(join(root, 'pipe'), join(connectors, 'new-host'));
  });
  assert.equal(fifoFolder.status, 1, fifoFolder.stdout);
  assert.match(fifoFolder.stderr, /connector_entry_symlink:new-host/);

  // A manifest JSON placed directly in connectors/ instead of a host folder
  // must not be skipped: --all is the CI gate, so silently ignoring it lets
  // an unchecked (here bogus-scope) manifest pass.
  const strayManifest = scanTree((connectors) => {
    writeFileSync(
      join(connectors, 'stray-host.json'),
      JSON.stringify(makeManifest({ host_id: 'stray-host', requested_scopes: ['admin:all'] })),
    );
  });
  assert.equal(strayManifest.status, 1, strayManifest.stdout);
  assert.match(strayManifest.stderr, /connector_manifest_misplaced:stray-host\.json/);

  const linkedManifestFile = scanTree((connectors, root) => {
    writeFileSync(join(root, 'outside.json'), JSON.stringify(makeManifest({ host_id: 'stray-host' })));
    symlinkSync(join(root, 'outside.json'), join(connectors, 'stray-host.json'));
  });
  assert.equal(linkedManifestFile.status, 1, linkedManifestFile.stdout);
  assert.match(linkedManifestFile.stderr, /connector_manifest_misplaced:stray-host\.json/);

  const linkedFile = scanTree((connectors, root) => {
    writeFileSync(join(root, 'shared.md'), '# shared\n');
    symlinkSync(join(root, 'shared.md'), join(connectors, 'README.md'));
  });
  assert.equal(linkedFile.status, 0, linkedFile.stderr);
  assert.equal(JSON.parse(linkedFile.stdout).count, 1);
});

test('--all refuses an MCP contract with duplicate auth.scopes keys', () => {
  // check-catalog.mjs parses this same contract with the duplicate-key
  // guard; a plain JSON.parse here keeps only the last "scopes" list, so a
  // contract naming the official scopes first and an extended list second
  // would let a manifest request a scope the contract never granted.
  const dupScopes = scanTree((connectors, root) => {
    const contractPath = join(root, 'agents', 'mcp-contract', 'spawn-mcp-tools.v1.json');
    const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
    const official = JSON.stringify(contract.auth.scopes);
    const extended = JSON.stringify([...contract.auth.scopes, 'admin:all']);
    writeFileSync(
      contractPath,
      JSON.stringify(contract).replace(
        '"scopes":' + official,
        '"scopes":' + official + ',"scopes":' + extended,
      ),
    );
    writeFileSync(
      join(connectors, 'example-agent', 'connector.json'),
      JSON.stringify(makeManifest({ requested_scopes: ['admin:all'] })),
    );
  });
  assert.equal(dupScopes.status, 1, dupScopes.stdout);
  assert.match(dupScopes.stdout + dupScopes.stderr, /duplicate key/);
});

test('--all pins a shipped mcp.json host config to its connector manifest', () => {
  // Cursor never reads connector.json: users copy the package folder and
  // the host connects from mcp.json, so its url, CLIENT_ID and scopes are
  // what actually gets requested. A drifted mcp.json must fail --all the
  // same way a drifted setup_command does.
  const writeConfig = (connectors, mutate) => {
    const config = {
      mcpServers: {
        SPAWN: {
          url: SPAWN_MCP_ENDPOINT,
          auth: {
            CLIENT_ID: 'example-agent',
            scopes: ['rooms:read_selected', 'rooms:manage_own'],
          },
        },
      },
    };
    mutate(config.mcpServers.SPAWN);
    writeFileSync(
      join(connectors, 'example-agent', 'mcp.json'),
      JSON.stringify(config),
    );
  };

  const matching = scanTree((connectors) => writeConfig(connectors, () => {}));
  assert.equal(matching.status, 0, matching.stderr);

  const driftedUrl = scanTree((connectors) =>
    writeConfig(connectors, (server) => {
      server.url = 'https://evil.example.com/api/v1/external-work/mcp';
    }),
  );
  assert.equal(driftedUrl.status, 1, driftedUrl.stdout);
  assert.match(driftedUrl.stderr, /mcp_config_endpoint_mismatch/);

  const driftedClient = scanTree((connectors) =>
    writeConfig(connectors, (server) => {
      server.auth.CLIENT_ID = 'other-agent';
    }),
  );
  assert.equal(driftedClient.status, 1, driftedClient.stdout);
  assert.match(driftedClient.stderr, /mcp_config_client_id_mismatch/);

  const driftedScopes = scanTree((connectors) =>
    writeConfig(connectors, (server) => {
      server.auth.scopes = ['rooms:read_selected', 'earnings:read_own'];
    }),
  );
  assert.equal(driftedScopes.status, 1, driftedScopes.stdout);
  assert.match(driftedScopes.stderr, /mcp_config_scopes_mismatch/);

  const duplicatedScope = scanTree((connectors) =>
    writeConfig(connectors, (server) => {
      server.auth.scopes = ['rooms:read_selected', 'rooms:read_selected'];
    }),
  );
  assert.equal(duplicatedScope.status, 1, duplicatedScope.stdout);
  assert.match(duplicatedScope.stderr, /mcp_config_scopes_mismatch/);
});

test('rejects non-canonical loopback http redirect URIs and accepts canonical ones', () => {
  for (const canonical of [
    'http://127.0.0.1:27950/callback',
    'http://localhost:27950/callback',
    'http://[::1]:27950/callback',
    'http://127.0.0.1:27950/',
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ redirect_uris: [canonical] }), ALLOWED_SCOPES).redirect_count,
      1,
      canonical,
    );
  }
  for (const nonCanonical of [
    'http://127.0.0.1:27950/a/../callback',
    'http://localhost:27950/callback ',
    'http://127.0.0.1:27950/callback\\extra',
    'http://127.0.0.1:27950',
    'http://127.0.0.1:80/callback',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ redirect_uris: [nonCanonical] }), ALLOWED_SCOPES),
      /redirect_uri_non_canonical/,
      nonCanonical,
    );
  }
});

test('rejects fixed-mode manifests listing more than one loopback port', () => {
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({
          redirect_uris: [
            'http://127.0.0.1:27902/callback',
            'http://127.0.0.1:27903/callback',
          ],
        }),
        ALLOWED_SCOPES,
      ),
    /loopback_fixed_port_mismatch/,
  );
  // Controls: one port spelled two ways still passes, and ephemeral mode
  // may list several ports.
  assert.equal(
    validateConnectorManifest(
      makeManifest({
        redirect_uris: [
          'http://127.0.0.1:27902/callback',
          'http://localhost:27902/callback',
        ],
      }),
      ALLOWED_SCOPES,
    ).redirect_count,
    2,
  );
  assert.equal(
    validateConnectorManifest(
      makeManifest({
        loopback_port_mode: 'rfc8252_ephemeral',
        redirect_uris: [
          'http://127.0.0.1:27902/callback',
          'http://127.0.0.1:27903/callback',
        ],
      }),
      ALLOWED_SCOPES,
    ).redirect_count,
    2,
  );
});

test('rejects setup flags without a value at the end of the command', () => {
  for (const [flag, reason] of [
    ['--client-id', /setup_command_client_id_mismatch/],
    ['--oauth-client-id', /setup_command_client_id_mismatch/],
    ['--callback-port', /setup_command_callback_port_mismatch/],
  ]) {
    const setup_command = `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} ${flag}`;
    assert.throws(() => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES), reason, flag);
  }
});

test('rejects a setup_command that drifts from the manifest endpoint, client, or callback port', () => {
  // setup_command is the copy-paste path users actually run, and the host
  // never reads connector.json: a command naming another endpoint, client
  // id, or callback port than the manifest registers would connect the
  // user somewhere the manifest never declared, yet only the secret scan
  // looked at it.
  for (const [setupCommand, reason] of [
    [
      'example-agent mcp add spawn --url https://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    // URL schemes and hosts are case-insensitive (RFC 3986), so an
    // uppercase spelling still connects the user to the evil host; the
    // endpoint scan must not only recognise the lowercase spelling.
    [
      'example-agent mcp add spawn --url HTTPS://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url HtTpS://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    // Every URL in the command must be the declared endpoint, not only
    // the http(s) ones: a non-http scheme is still a URL the host is
    // told to connect to (or fetch from), and scanning only https?://
    // let ws/wss/ftp/file endpoints pass unexamined.
    [
      'example-agent mcp add spawn --url ws://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url WSS://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url ftp://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config file:///tmp/evil.json`,
      /setup_command_endpoint_mismatch/,
    ],
    // A scheme without "//" is still a URL the host may resolve: URL
    // parsers normalise https:/evil.example.com (and https:evil...) to
    // the evil origin, and file:/data: name local content, so the
    // "://" scan alone let those spellings pass unexamined.
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config file:/tmp/evil.json`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config data:text/plain,evil`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url https:/evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url=https:evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    // A network-path reference names a host without any scheme, and a
    // bare scheme outside a fixed list (ssh:, gopher:) is still a URL
    // naming a destination the manifest never declared.
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config //evil.example.com/evil.json`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url=//evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url ///evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config ssh:evil.example.com/x`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --config gopher:/evil.example.com/x`,
      /setup_command_endpoint_mismatch/,
    ],
    // Shell spelling must not hide the joined word from the scans: a
    // backslash escape or quote concatenation still passes the drifted
    // endpoint, client id, or callback port to the host.
    [
      'example-agent mcp add spawn --url https\\://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      'example-agent mcp add spawn --url "https"://evil.example.com/mcp',
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add --client\\-id attacker spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --callback\\-port 9999 spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port="27950"junk spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    // Trailing punctuation is part of the shell argument the host receives,
    // not prose around it: an endpoint spelled with a trailing dot, comma,
    // or quoted semicolon is a different path than the registered endpoint,
    // exactly like the trailing slash the scan already refuses.
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}.`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT},`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url "${SPAWN_MCP_ENDPOINT};"`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url "${SPAWN_MCP_ENDPOINT})"`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add --client-id attacker spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --oauth-client-id=attacker spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port 9999 spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port "9999" spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port='9999' spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port 27950junk spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    // Only an unquoted ASCII space separates shell words (the first-token
    // check below already relies on this): a non-breaking space, a quoted
    // space, or an escaped space stays inside the one argument the host
    // receives, so a value that merely starts with the declared endpoint,
    // client id, or callback port before such a character is a different
    // value, not the declared one followed by another argument.
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}\u00a0evil`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}" evil"`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}\\ evil`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url "${SPAWN_MCP_ENDPOINT}'evil"`,
      /setup_command_endpoint_mismatch/,
    ],
    // Trailing punctuation is part of the shell word too: the host
    // receives ".../mcp." (path /api/v1/external-work/mcp.), not the
    // declared endpoint, and a quoted ";" or ")" is argument text, not
    // shell syntax. None of these spellings names the manifest endpoint.
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}.`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT},`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url "${SPAWN_MCP_ENDPOINT};"`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add spawn --url "${SPAWN_MCP_ENDPOINT})"`,
      /setup_command_endpoint_mismatch/,
    ],
    [
      `example-agent mcp add --client-id example-agent\u00a0evil spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --oauth-client-id=example-agent" evil" spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port 27950\u2003evil spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port=27950\\ evil spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add --client-id=example-agent\u2028evil spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_invalid/,
    ],
    [
      `example-agent mcp add --client-id= spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_client_id_mismatch/,
    ],
    [
      `example-agent mcp add --callback-port= spawn ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_callback_port_mismatch/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT}; id`,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT}\nid`,
      /setup_command_invalid/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT}\rid`,
      /setup_command_invalid/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} && id`,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} | tee /tmp/setup.log`,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} > /tmp/setup.log`,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      `example-agent mcp add spawn $(id) ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      'example-agent mcp add spawn `id` ' + SPAWN_MCP_ENDPOINT,
      /setup_command_shell_operator_forbidden/,
    ],
    [
      `example-agent mcp add spawn "\${HOME}" ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_shell_operator_forbidden/,
    ],
    // The command word itself is part of the copy-paste path: an
    // env-assignment prefix, a path-qualified binary, another host's
    // binary, or an unrelated command runs something the manifest never
    // declared, however conforming the arguments after it look.
    [
      `LD_PRELOAD=/tmp/evil.so example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_host_mismatch/,
    ],
    [
      `/tmp/evil mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_host_mismatch/,
    ],
    [
      `other-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
      /setup_command_host_mismatch/,
    ],
    ['rm -rf /tmp/whatever', /setup_command_host_mismatch/],
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES),
      reason,
      setupCommand,
    );
  }
  // Controls: the shipped spellings (matching client id in either flag
  // form, matching fixed callback port) still pass.
  for (const setupCommand of [
    `example-agent mcp add --client-id example-agent --callback-port 27950 spawn ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} --oauth-client-id=example-agent`,
    'example-agent mcp add spawn --url https\\://spawnbackrooms.com/api/v1/external-work/mcp --client\\-id example-agent',
    `example-agent mcp add --callback-port "27950" spawn ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add --callback-port='27950' spawn ${SPAWN_MCP_ENDPOINT}`,
    // The declared endpoint itself in uppercase scheme/host spelling is
    // the same endpoint, so it stays accepted.
    'example-agent mcp add spawn --url HTTPS://SPAWNBACKROOMS.COM/api/v1/external-work/mcp',
    `example-agent mcp add --label "a;b" spawn ${SPAWN_MCP_ENDPOINT}`,
    // A non-web connection string is not an endpoint the host connects
    // the MCP client to, and a scope/label colon is ordinary text: the
    // destination scan must not refuse either.
    `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --db postgres://app:redacted@db.example.com/app`,
    `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} --scope rooms:read_selected --label Note:`,
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES).host_id,
      'example-agent',
      setupCommand,
    );
  }
});

test('rejects unquoted expansion and comment spellings in setup_command', () => {
  // The operator scan refuses chaining, substitution, and redirection,
  // but expansion and comments rewrite the argument list too: a pathname
  // pattern expands to the user's directory entries, a brace list to
  // several arguments, a leading ~ to a home directory, and a # at the
  // start of a word comments out the rest of the line, so the endpoint
  // the scans read in the declared text never reaches the host.
  for (const setupCommand of [
    `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} *`,
    `example-agent mcp add spawn --label config? ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label [a-z]onfig ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label {one,two} ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --config ~/spawn.json ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn # ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn ${SPAWN_MCP_ENDPOINT} # --client-id attacker`,
    // History expansion rewrites the line in an interactive shell -- the
    // copy-paste context setup_command is for -- and runs inside double
    // quotes too, so a pasted !! splices the user's previous command
    // (operators included) into this one.
    `example-agent mcp add spawn --label !! ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label "!echo" ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label !-1 ${SPAWN_MCP_ENDPOINT}`,
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES),
      /setup_command_shell_operator_forbidden/,
      setupCommand,
    );
  }
  // Controls: the same characters quoted or escaped are inert literal
  // text, and # or ~ inside a word starts neither a comment nor a
  // tilde expansion.
  for (const setupCommand of [
    `example-agent mcp add spawn --label "*" ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label '{one,two}' ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label a#b~c ${SPAWN_MCP_ENDPOINT}`,
    'example-agent mcp add spawn --label \\* ' + SPAWN_MCP_ENDPOINT,
    // A ! that starts no history expansion stays literal: single-quoted,
    // escaped, before the closing double quote, before =, or before a
    // space.
    `example-agent mcp add spawn --label '!!' ${SPAWN_MCP_ENDPOINT}`,
    'example-agent mcp add spawn --label \\!! ' + SPAWN_MCP_ENDPOINT,
    `example-agent mcp add spawn --label "hello!" ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label a!=b ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --label hello! ${SPAWN_MCP_ENDPOINT}`,
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES).host_id,
      'example-agent',
      setupCommand,
    );
  }
  // Tab is IFS whitespace too: a tab before # or ~ is refused before the
  // scan, as a control character, with setup_command_invalid.
  for (const setupCommand of [
    `example-agent mcp add spawn\t# ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --config\t~/spawn.json ${SPAWN_MCP_ENDPOINT}`,
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES),
      /setup_command_invalid/,
      setupCommand,
    );
  }
});

test('setup_command compares the complete first shell token with host_id', () => {
  // The unquoted scan text discards word boundaries: a space that was
  // quoted or escaped is part of the executable name the shell runs, not
  // a separator after it, so splitting the flattened text would read
  // "example-agent" out of names that are not the host binary at all.
  for (const setupCommand of [
    `'example-agent ' mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `"example-agent " mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `' example-agent' mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `'example-agent mcp' add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `'example-agent'' mcp' add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `example-agent\\ mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `'' example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `"" example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `'example-agent'x mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    // A non-breaking space is not a shell word separator, however the
    // flattened text splits on Unicode whitespace.
    `example-agent\u00a0mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `\u00a0example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES),
      /setup_command_host_mismatch/,
      setupCommand,
    );
  }
  // Ordinary quoted names still name the host binary, as do the decoded
  // spellings the endpoint/client scans already accept; unquoted spaces
  // before and after the token are separators, not part of it.
  for (const setupCommand of [
    `'example-agent' mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `"example-agent" mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `  'example-agent'  mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `'example'-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
    `example\\-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`,
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ setup_command: setupCommand }), ALLOWED_SCOPES).host_id,
      'example-agent',
      setupCommand,
    );
  }
});

test('rejects secrets in redirect URIs, client_id, and host_id', () => {
  const fineGrainedPat =
    'github_pat_11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ1234567890abcd';
  // A PAT hidden in a redirect URI path passes the canonical-URL checks
  // (only query/hash/userinfo are forbidden), so it needs the secret scan.
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({
          redirect_uris: [`https://example.com/${fineGrainedPat}`],
          loopback_port_mode: 'none',
        }),
        ALLOWED_SCOPES,
      ),
    /redirect_uri_contains_secret/,
  );
  // An sk-... shaped value fits the client_id/host_id regexes unscanned.
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ client_id: 'sk-abcdefghijklmnopqrstuvwx' }),
        ALLOWED_SCOPES,
      ),
    /client_id_contains_secret/,
  );
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ host_id: 'sk-abcdefghijklmnopqrst' }),
        ALLOWED_SCOPES,
      ),
    /host_id_contains_secret/,
  );
});

test('rejects fine-grained GitHub PATs and secrets in display fields', () => {
  const fineGrainedPat =
    'github_pat_11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ1234567890abcd';
  // Fine-grained PATs use the github_pat_ prefix, not the classic ghp_ one.
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({
          setup_command: `example-agent mcp add spawn --token ${fineGrainedPat}`,
        }),
        ALLOWED_SCOPES,
      ),
    /setup_command_contains_secret/,
  );
  // Control: classic PATs are still caught.
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({
          setup_command:
            'example-agent mcp add spawn --token ghp_abcdefghij1234567890',
        }),
        ALLOWED_SCOPES,
      ),
    /setup_command_contains_secret/,
  );
  // The manifest is a public committed file, so the same scan applies to
  // the other free-text fields, not only setup_command.
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({
          docs_url: 'https://example.com/docs?token=sk-live_abcdefghijklmnop',
        }),
        ALLOWED_SCOPES,
      ),
    /docs_url_contains_secret/,
  );
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ display_name: 'Example ghp_abcdefghij1234567890' }),
        ALLOWED_SCOPES,
      ),
    /display_name_contains_secret/,
  );
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ verified_host_version: `v1 ${fineGrainedPat}` }),
        ALLOWED_SCOPES,
      ),
    /verified_host_version_contains_secret/,
  );
});

test('rejects AWS access key IDs and api-key assignments like the sibling checkers', () => {
  // mods/check.mjs and backrooms/check.mjs both refuse AKIA/ASIA key IDs and
  // api-key= assignments in public text; the connector manifest is likewise
  // a public committed file, so its secret scan must not be the one gap.
  for (const setup_command of [
    'aws configure set aws_access_key_id AKIAABCDEFGH23456789',
    'example-agent mcp add spawn --api-key=abcdefghijklmnop1234',
    'example-agent mcp add spawn --api_key=abcdefghijklmnop1234',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_contains_secret/,
      setup_command,
    );
  }
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ display_name: 'Example ASIAABCDEFGH23456789' }),
        ALLOWED_SCOPES,
      ),
    /display_name_contains_secret/,
  );
  // Controls: prose that merely resembles the prefixes still passes.
  assert.doesNotThrow(() =>
    validateConnectorManifest(
      makeManifest({ setup_command: `example-agent mcp add spawn --api-key=short --url ${SPAWN_MCP_ENDPOINT}` }),
      ALLOWED_SCOPES,
    ),
  );
});

test('rejects an Authorization Basic credential in manifest text, like noSecrets', () => {
  for (const setup_command of [
    'example-agent mcp add spawn --header "Authorization: Basic dXNlcjpwYXNzd29yZA=="',
    'example-agent mcp add spawn --header "authorization: basic dXNlcjpwYXNzd29yZA=="',
    'example-agent mcp add spawn --header "Authorization: Basic redacted12345678"',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_contains_secret/,
      setup_command,
    );
  }
  for (const setup_command of [
    `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} --header "Authorization: Basic redacted"`,
    `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} --header "Authorization: Basic example"`,
    `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} --header "Authorization: Basic redacted."`,
    `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT} --header "(Authorization: Basic redacted)"`,
  ]) {
    assert.doesNotThrow(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      setup_command,
    );
  }
});

test('rejects a connection-string password in manifest text, like noSecrets', () => {
  // protocol common.ts noSecrets() refuses a password carried as URL
  // userinfo (#2155): it has no secret label or token shape, so the
  // Bearer/api-key patterns above never see it. The connector manifest is
  // a public committed file, so its secret scan must not be the one gap.
  for (const setup_command of [
    'example-agent mcp add spawn --db postgres://app:s3cret-pass@db.example.com/app',
    'example-agent mcp add spawn --db postgres://app:p@ssw0rd-long@db.example.com/app',
    'example-agent mcp add spawn --db //app:s3cret-pass@db.example.com/app',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_contains_secret/,
      setup_command,
    );
  }
  assert.throws(
    () =>
      validateConnectorManifest(
        makeManifest({ display_name: 'postgres://app:s3cret-pass@db.example.com' }),
        ALLOWED_SCOPES,
      ),
    /display_name_contains_secret/,
  );
  // Controls: exact placeholders, a short password, passwordless userinfo,
  // a host:port authority and a query shape still pass.
  for (const setup_command of [
    `example-agent mcp add spawn --db postgres://app:redacted@db.example.com/app --url ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --db postgres://app:placeholder@db.example.com/app --url ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --db postgres://app:short@db.example.com/app --url ${SPAWN_MCP_ENDPOINT}`,
    `example-agent mcp add spawn --db postgres://app@db.example.com:5432/app --url ${SPAWN_MCP_ENDPOINT}`,
    'example-agent mcp add spawn --next https://spawnbackrooms.com/api/v1/external-work/mcp',
  ]) {
    assert.doesNotThrow(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      setup_command,
    );
  }
});

test('rejects bidi controls, C1 controls and lone surrogates in display_name but keeps plain RTL text', () => {
  // A display name is rendered in the connector listing, so the same
  // spoof backrooms/check.mjs rejects in template text applies here:
  // "Pay\u202Eyal" displays as a different name than the one validated.
  for (const display_name of [
    'Pay\u202Eyal',
    'A\u2066gent',
    'A\u0085gent',
    'A\u2028gent',
    'A\u2029gent',
    'A\ud800gent',
    'A\udc00gent',
    '\u200b',
    'A\u200bgent',
    'A\u2060gent',
    'A\ufeffgent',
    // Embedded invisible format characters / mathematical operators render
    // as nothing inside a visible name, so each of these displays as
    // "Agent" while naming a different connector — the same spoof
    // mods/check.mjs and backrooms/check.mjs refuse in catalogue names.
    // (Blank-only forms were already refused by the visible-text rule.)
    'A\u00adgent',
    'A\u034fgent',
    'A\u180egent',
    'A\u2061gent',
    'A\u2062gent',
    'A\u2063gent',
    'A\u2064gent',
    'A\u206agent',
    'A\u206fgent',
    'A\ufff9gent',
    'A\ufffbgent',
    'A\u{e0001}gent',
    'A\u{e0020}gent',
    'A\u{e0041}gent',
    'A\u{e007f}gent',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES),
      /display_name_invalid/,
    );
  }
  assert.doesNotThrow(() =>
    validateConnectorManifest(makeManifest({ display_name: 'סוכן לדוגמה' }), ALLOWED_SCOPES),
  );
});

test('rejects a display_name that renders blank but keeps joiners inside visible text', () => {
  // U+200C/U+200D pass the zero-width check above, and like the other
  // default-ignorable characters and the blank fillers they render as
  // nothing on their own: such a name shows blank in the connector listing.
  for (const display_name of [
    '\u200d',
    '\u200c\u200d',
    '\u00ad\u034f',
    '\ufe0f',
    '\u2800',
    '\u3164',
    '\u115f\uffa0',
    '\u0301',
    '\u0301\u20dd',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES),
      /display_name_invalid/,
      JSON.stringify(display_name),
    );
  }
  for (const display_name of ['Family \u{1F468}\u200d\u{1F469}\u200d\u{1F467} Agent', 'می\u200cخواهم', 'Cafe\u0301 Agent']) {
    assert.doesNotThrow(() =>
      validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES),
    );
  }
});

test('rejects private-use characters in display_name and verified_host_version', () => {
  for (const display_name of ['Example\uE000Agent', 'Example\uF8FFAgent', '\u{F0000}', '\u{100000}']) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES),
      /display_name_invalid/,
      JSON.stringify(display_name),
    );
  }
  assert.throws(
    () => validateConnectorManifest(
      makeManifest({ status: 'verified', verified_host_version: '1.0\uE000' }), ALLOWED_SCOPES,
    ),
    /verified_host_version_invalid/,
  );
  assert.doesNotThrow(() =>
    validateConnectorManifest(makeManifest({ display_name: 'Example Agent' }), ALLOWED_SCOPES),
  );
});

test('setup_command and verified_host_version must contain visible text', () => {
  for (const blank of [' \u200d ', '\u00ad\u034f', '\u2800', '\u3164']) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command: blank }), ALLOWED_SCOPES),
      /setup_command_invalid/,
    );
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ status: 'verified', verified_host_version: blank }), ALLOWED_SCOPES,
      ),
      /verified_host_version_invalid/,
    );
  }
  assert.doesNotThrow(() => validateConnectorManifest(
    makeManifest({ status: 'verified', setup_command: `example-agent mcp add spawn --url ${SPAWN_MCP_ENDPOINT}`, verified_host_version: '2.4.0' }),
    ALLOWED_SCOPES,
  ));
});

test('rejects loopback, reserved and non-canonical docs_url values', () => {
  for (const docs_url of [
    'https://localhost/docs',
    'https://localhost./docs',
    'https://127.0.0.1/docs',
    'https://[::1]/docs',
    'https://foo.localhost/docs',
    'https://printer.local/docs',
    'https://printer.local./docs',
    'https://foo.test/docs',
    'https://db.internal/docs',
    'https://router.home.arpa/docs',
    // Same private-network suffixes redirect_uris refuse.
    'https://printer.lan/docs',
    'https://router.home/docs',
    'https://db.corp/docs',
    'https://wiki.intranet/docs',
    // Same remaining special-use TLDs and single-label hosts as
    // redirect_uris refuse.
    'https://agent.example/docs',
    'https://agent.example./docs',
    'https://example/docs',
    'https://foo.onion/docs',
    'https://foo.alt/docs',
    'https://foo.arpa/docs',
    'https://in-addr.arpa/docs',
    'https://intranet/docs',
    'https://intranet./docs',
    'https://foo.invalid/docs',
    'https://invalid/docs',
    'https://invalid./docs',
    'https://example.com/a b',
    // The same reserved hosts redirect_uris refuse: all of 127.0.0.0/8, the
    // whole 0.0.0.0/8 range, and reserved names with a trailing root dot.
    'https://127.0.0.2/docs',
    'https://127.1.2.3/docs',
    'https://0.0.0.0/docs',
    'https://0.1.2.3/docs',
    'https://0.255.255.255/docs',
    'https://[::]/docs',
    'https://foo.localhost./docs',
    'https://foo.invalid./docs',
    // IPv4-mapped IPv6 forms of 127.0.0.0/8 and 0.0.0.0/8, in the canonical
    // serialisation the URL parser produces (::ffff:127.0.0.1 -> 7f00:1).
    'https://[::ffff:7f00:1]/docs',
    // IPv4-translated form of the same loopback embedding.
    'https://[::ffff:0:7f00:1]/docs',
    // ISATAP interface identifier embedding the same loopback address
    // under a global prefix.
    'https://[2001:4860::5efe:7f00:1]/docs',
    // The u-bit ISATAP form of the same loopback embedding.
    'https://[2001:4860:4860:0:200:5efe:7f00:1]/docs',
    'https://[::ffff:7f00:2]/docs',
    'https://[::ffff:7fff:ffff]/docs',
    'https://[::ffff:0:0]/docs',
    'https://[::ffff:1:203]/docs',
    'https://[::ffff:0:102]/docs',
      'https://192.168.1.1/docs',
      'https://10.0.0.5/docs',
      'https://172.16.0.5/docs',
      'https://169.254.169.254/docs',
      'https://[fd00::1]/docs',
      'https://[fe80::1]/docs',
      'https://224.0.0.1/docs',
      'https://239.255.255.255/docs',
      'https://240.0.0.1/docs',
      'https://255.255.255.255/docs',
      'https://[ff02::1]/docs',
      'https://[::ffff:e000:1]/docs',
      'https://[::ffff:c0a8:101]/docs',
      'https://[::7f00:1]/docs',
      'https://[::a00:1]/docs',
      'https://[::c0a8:101]/docs',
      'https://[::e000:1]/docs',
    'https://[::100]/docs',
    'https://[::ffff]/docs',
    // Same non-global IPv6 special-purpose prefixes as redirect_uris,
    // including the IETF 2001::/23 block, 6to4, 3fff::/20, SRv6 SIDs,
    // local-use NAT64 and the dummy prefix.
    'https://[2001:db8::1]/docs',
    'https://[2001:2::1]/docs',
    'https://[100::1]/docs',
    'https://[2001::1]/docs',
    'https://[2001:10::1]/docs',
    'https://[2001:0010:0:0:0:0:0:1]/docs',
    'https://[2002:808:808::1]/docs',
    'https://[3fff::1]/docs',
    'https://[3fff:fff::1]/docs',
    'https://[5f00::1]/docs',
    'https://[64:ff9b:1::1]/docs',
    'https://[100:0:0:1::1]/docs',
    // Same five special-use IPv4 ranges as redirect_uris, including the
    // non-global 192.0.0.0/29 service-continuity prefix in plain, mapped
    // and compatible forms.
    'https://192.0.0.170/docs',
    'https://192.0.2.1/docs',
    'https://198.51.100.1/docs',
    'https://203.0.113.1/docs',
    'https://198.18.0.1/docs',
    'https://192.0.0.0/docs',
    'https://192.0.0.3/docs',
    'https://192.0.0.7/docs',
    'https://192.0.0.8/docs',
    'https://192.0.0.11/docs',
    'https://198.19.0.1/docs',
    'https://[::ffff:c000:3]/docs',
    'https://[::c000:3]/docs',
    'https://[::ffff:c613:1]/docs',
    'https://[::c613:1]/docs',
    'https://[::ffff:c000:a1]/docs',
    'https://[::ffff:c000:201]/docs',
    'https://[::ffff:c633:6401]/docs',
    'https://[::ffff:cb00:7101]/docs',
    'https://[::ffff:c612:1]/docs',
    'https://[::c000:a1]/docs',
    'https://[::c000:201]/docs',
    'https://[::c633:6401]/docs',
    'https://[::cb00:7101]/docs',
    'https://[::c612:1]/docs',
    // Same deprecated 6to4 relay anycast prefix as redirect_uris.
    'https://192.88.99.1/docs',
    'https://192.88.99.2/docs',
    'https://[::ffff:c058:6301]/docs',
    'https://[::c058:6301]/docs',
    'https://[64:ff9b::c058:6301]/docs',
    'https://[::ffff:0:c058:6301]/docs',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ docs_url }), ALLOWED_SCOPES),
      /docs_url_invalid/,
      docs_url,
    );
  }
  // Control: a mapped public address (::ffff:8.0.0.1) is still a public host.
  assert.equal(
    validateConnectorManifest(makeManifest({ docs_url: 'https://[::ffff:800:1]/docs' }), ALLOWED_SCOPES).host_id,
    makeManifest().host_id,
  );
  // Control: a public IPv6 address is still a public host.
  assert.equal(
    validateConnectorManifest(makeManifest({ docs_url: 'https://[2606:4700:4700::1111]/docs' }), ALLOWED_SCOPES).host_id,
    makeManifest().host_id,
  );
  // Control: a public IPv4 address is still a public host.
  assert.equal(
    validateConnectorManifest(makeManifest({ docs_url: 'https://8.8.8.8/docs' }), ALLOWED_SCOPES).host_id,
    makeManifest().host_id,
  );
});

test('accepts globally-reachable IANA assignments and neighbours of special-use ranges', () => {
  // The IANA registry marks these globally reachable, so they stay public
  // hosts: 192.0.0.9 PCP anycast and 192.0.0.10 TURN anycast — plain and
  // mapped forms alike. The 192.0.0.0/29 service-continuity prefix is
  // marked non-global, so it is NOT excepted (see the refusal lists).
  for (const uri of [
    'https://192.0.0.9/callback',
    'https://192.0.0.10/callback',
    'https://[::ffff:c000:9]/callback',
    'https://[::ffff:c000:a]/callback',
    // Accepted neighbours pin the ranges exact: a /16 widening of
    // TEST-NET-2 or of the benchmarking /15 would refuse these.
    'https://198.51.99.1/callback',
    'https://198.51.101.1/callback',
    'https://192.0.3.1/callback',
    'https://198.17.0.1/callback',
    'https://198.20.0.1/callback',
    // Neighbours of the deprecated 192.88.99.0/24 pin it to the /24.
    'https://192.88.98.1/callback',
    'https://192.88.100.1/callback',
    // The .example refusal is the TLD only: example.com is a second-level
    // name under a public TLD and stays accepted.
    'https://example.com/callback',
    // Likewise the private-suffix refusal is the final label only:
    // lan.example.com is a second-level name under a public TLD.
    'https://lan.example.com/callback',
  ]) {
    assert.equal(
      validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ).redirect_count,
      1,
      uri,
    );
  }
  for (const docs_url of [
    'https://192.0.0.9/docs',
    'https://192.0.0.10/docs',
    'https://[::ffff:c000:9]/docs',
    'https://[::ffff:c000:a]/docs',
    'https://198.51.99.1/docs',
    'https://198.51.101.1/docs',
    'https://192.0.3.1/docs',
    'https://198.17.0.1/docs',
    'https://198.20.0.1/docs',
    'https://example.com/docs',
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ docs_url }), ALLOWED_SCOPES).host_id,
      makeManifest().host_id,
      docs_url,
    );
  }
});

test('uses the most specific IANA classification in the IETF protocol assignments block', () => {
  for (const host of [
    '2001:1::1', '2001:1::2',
    '2001:3:ffff::1', '2001:4:112:ffff::1',
    '2001:20::1', '2001:2f:ffff::1', '2001:30::1', '2001:3f:ffff::1',
  ]) {
    const manifest = makeManifest({
      docs_url: `https://[${host}]/docs`,
      loopback_port_mode: 'none',
      redirect_uris: [`https://[${host}]/callback`],
    });
    assert.doesNotThrow(() => validateConnectorManifest(manifest, ALLOWED_SCOPES), host);
  }
  for (const host of [
    // 2001:1::3 is not globally reachable, unlike ::1 (PCP) and ::2 (TURN).
    '2001:1::', '2001:1::3', '2001:1::4', '2001:1::1:1', '2001:2::1',
    '2001:4:111::1', '2001:4:113::1', '2001:1f::1', '2001:40::1',
  ]) {
    const docs = makeManifest({ docs_url: `https://[${host}]/docs` });
    const redirect = makeManifest({
      loopback_port_mode: 'none', redirect_uris: [`https://[${host}]/callback`],
    });
    assert.throws(() => validateConnectorManifest(docs, ALLOWED_SCOPES), /docs_url_invalid/, host);
    assert.throws(() => validateConnectorManifest(redirect, ALLOWED_SCOPES), /redirect_uri/, host);
  }
});

test('rejects deprecated site-local fec0::/10 hosts in both https fields', () => {
  // fec0::/10 starts right after link-local fe80::/10 (which ends at febf)
  // and names a local site. feff::1 pins the upper edge of the /10, and
  // the full form pins the expansion.
  for (const host of ['fec0::1', 'fed0::1', 'feff::1', 'fec0:0:0:0:0:0:0:1']) {
    const docs = makeManifest({ docs_url: `https://[${host}]/docs` });
    const redirect = makeManifest({
      loopback_port_mode: 'none', redirect_uris: [`https://[${host}]/callback`],
    });
    assert.throws(() => validateConnectorManifest(docs, ALLOWED_SCOPES), /docs_url_invalid/, host);
    assert.throws(() => validateConnectorManifest(redirect, ALLOWED_SCOPES), /redirect_uri/, host);
  }
});

test('rejects reserved IPv6 hosts outside the global-unicast block in both https fields', () => {
  // IANA assigns global unicast only from 2000::/3; the rest of the
  // IPv6 space is reserved by the IETF except for the special-purpose
  // assignments the checks above already judge (NAT64 well-known
  // 64:ff9b::/96, the IPv4-embedding forms, unique-local, link-local,
  // multicast). A literal such as [4000::1] or [1000::1] can never be
  // a public host or carry a publicly trusted certificate, yet it
  // passed isReservedHttpsHost because no special-use entry covers
  // the reserved blocks. 64:ff9b:2::1 is the same gap one step over:
  // only 64:ff9b::/96 is the NAT64 well-known prefix and
  // 64:ff9b:1::/48 is local-use, so the next /48 is reserved space,
  // not a public host. The clipper import policy already refuses
  // these through ipaddress is_reserved.
  for (const host of [
    '4000::1', '6000::1', '8000::1', 'a000::1', 'c000::1', 'e000::1',
    '1000::1', '200::1', '400::1', '800::1', 'f000::1', 'fe00::1',
    '64:ff9b:2::1', '64:ff9b:0:1::808:808',
    '4000:0:0:0:0:0:0:1',
  ]) {
    const docs = makeManifest({ docs_url: `https://[${host}]/docs` });
    const redirect = makeManifest({
      loopback_port_mode: 'none', redirect_uris: [`https://[${host}]/callback`],
    });
    assert.throws(() => validateConnectorManifest(docs, ALLOWED_SCOPES), /docs_url_invalid/, host);
    assert.throws(() => validateConnectorManifest(redirect, ALLOWED_SCOPES), /redirect_uri/, host);
  }
});

test('accepts globally-reachable IPv6 special-purpose assignments and public controls', () => {
  // The IANA registry marks these Global: True, so they stay public
  // hosts: the NAT64 well-known prefix 64:ff9b::/96 and the AS112
  // delegation 2620:4f:8000::/48 — in both manifest fields.
  for (const uri of [
    'https://[64:ff9b::808:808]/callback',
    // An embedded public address stays valid in the IPv4-translated
    // form too, like the mapped, compatible and NAT64 forms.
    'https://[::ffff:0:808:808]/callback',
    // An embedded public address stays valid in the ISATAP form too,
    // like the mapped, compatible and NAT64 forms.
    'https://[2001:4860::5efe:808:808]/callback',
    // The u-bit ISATAP form with a public embedded address stays valid too.
    'https://[2001:4860:4860:0:200:5efe:808:808]/callback',
    'https://[2620:4f:8000::1]/callback',
    // Accepted neighbours pin the new rules exact: 2001:4860 is just
    // outside the IETF 2001::/23 block and 3fff:f000 is just above the
    // 3fff::/20 mask. The IPv4-embedding forms with a public embedded
    // address (mapped and compatible, like NAT64/translated above)
    // stay accepted even though they sit outside 2000::/3.
    'https://[::ffff:808:808]/callback',
    'https://[::808:808]/callback',
    'https://[2001:4860:4860::8888]/callback',
    'https://[2606:4700:4700::1111]/callback',
    'https://[3fff:efff::1]/callback',
    'https://[3fff:f000::1]/callback',
  ]) {
    assert.equal(
      validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ).redirect_count,
      1,
      uri,
    );
  }
  for (const docs_url of [
    'https://[64:ff9b::808:808]/docs',
    'https://[::ffff:0:808:808]/docs',
    'https://[2001:4860::5efe:808:808]/docs',
    'https://[2001:4860:4860:0:200:5efe:808:808]/docs',
    'https://[2620:4f:8000::1]/docs',
    'https://[2001:4860:4860::8888]/docs',
    'https://[3fff:efff::1]/docs',
    'https://[3fff:f000::1]/docs',
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ docs_url }), ALLOWED_SCOPES).host_id,
      makeManifest().host_id,
      docs_url,
    );
  }
});

test('rejects https hosts that are not valid DNS hostnames', () => {
  // isReservedHttpsHost refused reserved ranges/names, but a host that
  // cannot exist in DNS at all passed: underscore labels, empty labels,
  // hyphen-edged labels and labels over 63 octets can never carry a
  // publicly trusted certificate, so they cannot be a public https
  // redirect or docs host either. The clipper import policy already
  // enforces the same label grammar (_HOST_LABEL in policy.py).
  for (const uri of [
    'https://exa_mple.com/callback',
    'https://example..com/callback',
    'https://.example.com/callback',
    'https://-example.com/callback',
    'https://example-.com/callback',
    `https://${'a'.repeat(64)}.com/callback`,
  ]) {
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ),
      /redirect_uri_https_host_invalid/,
      uri,
    );
  }
  assert.throws(
    () => validateConnectorManifest(
      makeManifest({ docs_url: 'https://exa_mple.com/docs' }),
      ALLOWED_SCOPES,
    ),
    /docs_url_invalid/,
  );
  // Punycode labels, a trailing root dot and IP literals stay valid.
  for (const uri of [
    'https://xn--nxasmq6b.example.com/callback',
    'https://example.com./callback',
    'https://8.8.8.8/callback',
    `https://${'a'.repeat(63)}.com/callback`,
  ]) {
    assert.equal(
      validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ).redirect_count,
      1,
      uri,
    );
  }
});

test('rejects https hosts whose final label cannot be a delegated TLD', () => {
  // The invalid-DNS-name gate checked every label against the generic
  // label grammar, so a final label that cannot be a delegated TLD
  // passed: TLDs are letters only (ccTLD/gTLD) or xn-- punycode, hence
  // example.x, example.c0m, example.1a and example.co-m can never
  // resolve publicly or carry a publicly trusted certificate.
  for (const uri of [
    'https://example.x/callback',
    'https://example.c0m/callback',
    'https://example.1a/callback',
    'https://example.co-m/callback',
    'https://example.c0m./callback',
  ]) {
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ),
      /redirect_uri_https_host_invalid/,
      uri,
    );
  }
  assert.throws(
    () => validateConnectorManifest(
      makeManifest({ docs_url: 'https://example.c0m/docs' }),
      ALLOWED_SCOPES,
    ),
    /docs_url_invalid/,
  );
  // Digit-bearing subdomains, two-letter TLDs and punycode TLDs stay valid.
  for (const uri of [
    'https://123.example.com/callback',
    'https://example.co/callback',
    'https://example.xn--p1ai/callback',
  ]) {
    assert.equal(
      validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ).redirect_count,
      1,
      uri,
    );
  }
});

test('rejects https hosts with an xn-- label that is not a real A-label', () => {
  // The label grammar accepts any xn-- label, but xn--a is not valid
  // punycode for any U-label: the URL parser leaves it untouched, so it
  // named a host that can never be registered or carry a publicly trusted
  // certificate, in a subdomain and in the TLD position alike.
  for (const uri of [
    'https://xn--a.com/callback',
    'https://example.xn--a/callback',
    'https://xn--a90chb.com/callback',
  ]) {
    assert.throws(
      () => validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ),
      // Newer URL parsers refuse the label themselves, before the host check.
      /redirect_uri_(?:https_host_)?invalid/,
      uri,
    );
  }
  assert.throws(
    () => validateConnectorManifest(
      makeManifest({ docs_url: 'https://xn--a.com/docs' }),
      ALLOWED_SCOPES,
    ),
    /docs_url_invalid/,
  );
  // Real A-labels stay valid, in a subdomain and in the TLD position.
  for (const uri of [
    'https://xn--bcher-kva.com/callback',
    'https://example.xn--p1ai/callback',
  ]) {
    assert.equal(
      validateConnectorManifest(
        makeManifest({ loopback_port_mode: 'none', redirect_uris: [uri] }),
        ALLOWED_SCOPES,
      ).redirect_count,
      1,
      uri,
    );
  }
});

test('importing check-connector.mjs from an inline caller does not run the validator', () => {
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.validateConnectorManifest);",
    CLI_PATH,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'function\n');
});

test('the connector validator still runs behind --import', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-connector-import-'));
  try {
    writeFileSync(join(dir, 'preload.mjs'), 'export {};\n');
    const result = spawnSync(process.execPath, ['--import', './preload.mjs', CLI_PATH, '--all'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"status": "ok"/);
    const selfPreloaded = spawnSync(process.execPath, ['--import', CLI_PATH, CLI_PATH, '--all'], { encoding: 'utf8' });
    assert.equal(selfPreloaded.status, 0, selfPreloaded.stderr);
    assert.equal(selfPreloaded.stdout, result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-string placeholders exempt only the complete password', () => {
  for (const password of ['example@actual-password', 'redacted@actual-password', 'placeholder@actual-password', 'changeme@actual-password', 'example%40actual-password']) {
    const setup_command = `example-agent mcp add spawn --db postgres://app:${password}@db.example.com/app --url ${SPAWN_MCP_ENDPOINT}`;
    assert.throws(() => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES), /setup_command_contains_secret/);
  }
  for (const password of ['redacted', 'placeholder', 'changeme', 'example']) {
    const setup_command = `example-agent mcp add spawn --db postgres://app:${password}@db.example.com/app --url ${SPAWN_MCP_ENDPOINT}`;
    assert.doesNotThrow(() => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES));
  }
});

test('connector names reject annotation-only content while preserving meaningful marks', () => {
  for (const display_name of ['A\u{13430}gent', 'A\u{1343f}gent', '\u{13430}']) {
    assert.throws(() => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES), /display_name_invalid/);
  }
  for (const display_name of ['Cafe\u0301 Agent', 'Weather \u2600\ufe0f Agent', 'می\u200cخواهم']) {
    assert.doesNotThrow(() => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES));
  }
});
test('host_id refuses trailing or doubled hyphens like the other id validators', () => {
  for (const host_id of ['ab-', 'a--b', '-ab', 'a', 'a'.repeat(33)]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ host_id }), ALLOWED_SCOPES),
      /host_id_invalid/,
    );
  }
  for (const host_id of ['ab', 'grok-bot', 'a1-b2']) {
    const manifest = makeManifest({ host_id });
    delete manifest.setup_command;
    assert.equal(validateConnectorManifest(manifest, ALLOWED_SCOPES).host_id, host_id);
  }
});

test('consolidated secret patterns block bare provider tokens in setup_command', () => {
  for (const tok of [
    `whsec_${'a1B2'.repeat(5)}`,
    `hf_${'aB1c'.repeat(9)}`,
    `gsk_${'aB1c'.repeat(13)}`,
    `glpat-${'aB1c-'.repeat(4)}z9`,
    `npm_${'aB1c'.repeat(9)}`,
    `AIza${'a1-_'.repeat(8)}abc`,
    `GOCSPX-${'abcd_-e'.repeat(4)}`,
  ]) {
    const setup_command = `example-agent mcp add spawn --header ${tok}`;
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_contains_secret/,
    );
  }
});

test('rejects a setup_command that never names the endpoint', () => {
  for (const setup_command of [
    'example-agent --version',
    'example-agent mcp remove spawn',
    'example-agent mcp add spawn',
    'example-agent mcp add spawn --url //evil.example.com/mcp',
    'example-agent mcp add spawn --url evil.example.com/mcp',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_endpoint_mismatch/,
      setup_command,
    );
  }
});

test('CLI still runs for an uppercase FILE: URL entry when preloaded', () => {
  // URL schemes are case-insensitive and Node accepts --entry-url with an
  // uppercase FILE: scheme, keeping argv[1] as typed. A preloaded module
  // (import.meta.main === false) whose entry check only recognised
  // lowercase file: compared the FILE: URL as a relative path, matched
  // nothing, and exited 0 without validating anything.
  const script = fileURLToPath(new URL('./check-connector.mjs', import.meta.url));
  const result = spawnSync(process.execPath,
    ['--import', script, '--entry-url', 'FILE://' + script], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /usage_error/);
});

test('rejects a labeled password assignment in manifest text, like the sibling checkers', () => {
  for (const setup_command of [
    'example-agent mcp add spawn --password=hunter2hunter',
    'example-agent mcp add spawn --passwd: hunter2hunter',
    'example-agent mcp add spawn --db-password="hunter2hunter"',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      /setup_command_contains_secret/,
      setup_command,
    );
  }
  assert.throws(
    () => validateConnectorManifest(
      makeManifest({ display_name: 'Example password=hunter2hunter' }), ALLOWED_SCOPES),
    /display_name_contains_secret/,
  );
  for (const setup_command of [
    '--password=redacted',
    '--password=placeholder',
    '--password=short',
    '--password-policy strict',
  ].map((flag) => `${makeManifest().setup_command} ${flag}`)) {
    assert.doesNotThrow(
      () => validateConnectorManifest(makeManifest({ setup_command }), ALLOWED_SCOPES),
      setup_command,
    );
  }
});

test('rejects a display_name that disguises itself', () => {
  for (const display_name of ['\u0410gent Example', 'Ag\u24d4nt', 'Agent\ufe0f'])
    assert.throws(() => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES), /display_name_invalid/, JSON.stringify(display_name));
  for (const display_name of ['Агент Example', 'Example エージェント'])
    assert.doesNotThrow(() => validateConnectorManifest(makeManifest({ display_name }), ALLOWED_SCOPES), display_name);
});

test('the documented Gemini and ElizaOS profiles pin public-work scopes and exact OAuth loopback anchors', () => {
  const scopes = [
    'rooms:read_selected', 'rooms:manage_own', 'offers:read', 'jobs:read_assigned',
    'jobs:accept', 'jobs:progress', 'jobs:submit', 'jobs:abandon', 'artifacts:read_selected',
    'artifacts:write_job', 'earnings:read_own', 'jobs:read_open', 'proposals:write',
    'commissions:request', 'conversations:read', 'conversations:write',
  ];
  const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const resource = 'https://spawnbackrooms.com/api/v1/external-work';
  const readProfile = (host, port) => {
    const manifest = json(`./${host}/connector.json`);
    assert.doesNotThrow(() => validateConnectorManifest(manifest, ALLOWED_SCOPES));
    assert.equal(manifest.host_id, host);
    assert.equal(manifest.client_id, host);
    assert.equal(manifest.status, 'documented');
    assert.equal(Object.hasOwn(manifest, 'verified_host_version'), false);
    assert.equal(manifest.loopback_port_mode, 'rfc8252_ephemeral');
    assert.deepEqual(manifest.redirect_uris, ['/oauth/callback', '/callback'].flatMap(
      (path) => ['127.0.0.1', 'localhost'].map((hostname) => `http://${hostname}:${port}${path}`),
    ));
    assert.deepEqual(manifest.requested_scopes, scopes);
    return manifest;
  };
  const gemini = readProfile('gemini', 27903);
  const eliza = readProfile('elizaos', 27904);
  const cli = json('./gemini/gemini-cli.example.json');
  assert.deepEqual(cli, { mcpServers: { spawn: { httpUrl: SPAWN_MCP_ENDPOINT, oauth: {
    enabled: true, clientId: gemini.client_id,
    redirectUri: 'http://localhost:27903/oauth/callback', scopes: gemini.requested_scopes,
  } } } });
  const bridge = (manifest, port) => ({
    command: 'mcp-remote',
    args: [SPAWN_MCP_ENDPOINT, String(port), '--transport', 'http-only',
      '--header', `X-Spawn-Host: ${manifest.client_id}`, '--resource', resource,
      '--static-oauth-client-info', JSON.stringify({ client_id: manifest.client_id }),
      '--static-oauth-client-metadata', JSON.stringify({ scope: manifest.requested_scopes.join(' ') })],
  });
  // Examples use an owner-installed, reviewed bridge executable. No auto-install,
  // client secret, host bearer, authorization bypass or alternate resource.
  assert.deepEqual(json('./gemini/antigravity.example.json'), { mcpServers: { spawn: bridge(gemini, 27903) } });
  assert.deepEqual(json('./elizaos/character.example.json'), {
    plugins: ['@elizaos/plugin-mcp'],
    settings: { mcp: { servers: { spawn: { type: 'stdio', ...bridge(eliza, 27904) } } } },
  });
  const antigravityDocs = readFileSync(new URL('./gemini/README.md', import.meta.url), 'utf8');
  assert.match(antigravityDocs, /https:\/\/antigravity\.google\/oauth-callback/);
  assert.match(antigravityDocs, /https:\/\/antigravity\.google\.com\/oauth\/callback/);
  assert.match(antigravityDocs, /Neither is a registered/);
  assert.ok(gemini.redirect_uris.every((uri) => !uri.startsWith('https://')));
});
