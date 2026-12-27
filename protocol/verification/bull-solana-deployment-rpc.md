# Solana deployment read-only qualification

This is an operator diagnostic for the existing Solana deployment observer. It is **not** a wallet, production endpoint, financial verifier, historical program execution proof, or assertion of RPC administrative independence.

The ordinary protocol test suite uses synthetic HTTP responses and makes no live requests. Explicitly run the actual public observation with Node 24 and installed protocol dependencies:

```sh
cd protocol
BULL_SOLANA_PUBLIC_OBSERVE=1 npx --no-install vitest run spawn-backend/tests/bull-solana-public-observation.test.ts
```

The separate workflow is started by hand (`workflow_dispatch`) and never runs on a pull request; it is not a retry loop or ongoing public-RPC monitor. Of the two public servers, PublicNode has not served the block of the last deployment, so expect a held result until a server that keeps old blocks is chosen. It uses the documented [Solana public mainnet endpoint](https://solana.com/developers/docs/references/clusters) and [PublicNode endpoint](https://solana.publicnode.com/). The sources are not production archival RPC recommendations. Matching distinct hostnames do not prove independent administration.

The transport accepts two operator-selected HTTPS endpoints (credentials in userinfo and fragments refused), only the four exact deployment reads and the fixed agreement/ProgramData/mint account batch. No redirect following, retries, writes, signing, transaction lookup or arbitrary account batches. Limits: 40 requests per source, 16 MiB per response, 64 MiB per source, 10-second call deadline and 120-second pair budget. One concurrent request per source. Raw URLs, provider error bodies and credentials never appear in the diagnostic. Public logs contain only the fixed public endpoint labels, public account evidence, counts and stable hold codes. A missing, lagged, refused or mismatched observation is a failed live qualification, not evidence of absence, source semantics, funding or terminal disposition. All economic authority flags remain false.
