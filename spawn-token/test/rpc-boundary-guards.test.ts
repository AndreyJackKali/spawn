import { describe, expect, it } from 'vitest';
import { Connection, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { prepareLaunch } from '../src/launch.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';
import { BLOCKHASH, clock, input, rpc } from './fixtures.js';

const info = (lamports: number, data: Buffer = Buffer.alloc(0)): AccountInfo<Buffer> => ({
  lamports,
  data,
  owner: PublicKey.default,
  executable: false,
  rentEpoch: 0,
});

async function makeFixture() {
  const launch = await prepareLaunch(input, rpc(), clock);
  const tx = Transaction.from(Buffer.from(launch.unsigned_transaction_base64, 'base64'));
  const message = tx.compileMessage();
  const writable = message.accountKeys.filter((_, i) => message.isAccountWritable(i));
  const pre = writable.map(() => info(10_000_000));
  const post = writable.map(k => ({
    ...info(10_000_000),
    owner: k.toBase58(),
    data: ['', 'base64'],
  }));
  const connection: Record<string, any> = {
    getGenesisHash: async () => input.expected_genesis_hash,
    getAccountInfo: async () => ({ ...info(1), executable: true }),
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }),
    getBlockHeight: async () => 80,
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 50 }, value: pre }),
    simulateTransaction: async () => ({ context: { slot: 50 }, value: { err: null, accounts: post } }),
    getMinimumBalanceForRentExemption: async () => 1_000_000,
    getFeeForMessage: async () => ({ context: { slot: 50 }, value: 10_000 }),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', err: null, slot: 51 }] }),
    getTransaction: async () => ({ slot: 51, meta: { err: null }, transaction: { message, signatures: ['sig'] } }),
    getAccountInfoAndContext: async () => ({ context: { slot: 51 }, value: info(1) }),
  };
  return {
    tx,
    connection,
    adapters: createSolanaRpcAdapters(connection as unknown as Connection),
  };
}

describe('createSolanaRpcAdapters boundary guards', () => {
  it('rejects transactions missing feePayer with LaunchError(MISSING_PAYER) instead of raw TypeError', async () => {
    const f = await makeFixture();
    const noPayer = Object.assign(Object.create(Object.getPrototypeOf(f.tx)), f.tx, { feePayer: undefined });
    await expect(f.adapters.launch.simulateAndQuote(noPayer)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'MISSING_PAYER',
    });
  });

  it('rejects trailing bytes instead of quoting a different message', async () => {
    const f = await makeFixture();
    const message = f.tx.serializeMessage();
    const padded = Buffer.concat([message, Buffer.from([0])]);
    await expect(f.adapters.launch.getFeeForMessage(padded.toString('base64'))).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_MESSAGE_BASE64',
    });
    await expect(f.adapters.launch.getFeeForMessage(message.toString('base64'))).resolves.toBe('10000');
  });

  it('rejects malformed base64 and null fee responses in getFeeForMessage with LaunchError', async () => {
    const f = await makeFixture();
    for (const bad of ['', '!!!not-base64!!!', 'abc', null as unknown as string]) {
      await expect(f.adapters.launch.getFeeForMessage(bad)).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_MESSAGE_BASE64',
      });
    }
    f.connection.getFeeForMessage = async () => null;
    await expect(
      f.adapters.launch.getFeeForMessage(f.tx.serializeMessage().toString('base64')),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_FEE_RESPONSE',
    });
  });

  it('rejects array signature-status entries and unknown confirmationStatus values with INVALID_SIGNATURE_STATUS', async () => {
    const f = await makeFixture();
    const arrEntry: any = [];
    arrEntry.err = null;
    arrEntry.slot = 51;
    arrEntry.confirmationStatus = 'finalized';
    f.connection.getSignatureStatuses = async () => ({ value: [arrEntry] });
    await expect(f.adapters.receipt.getSignatureStatus('sig')).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_SIGNATURE_STATUS',
    });

    for (const badStatus of ['bogus', 123, {}]) {
      f.connection.getSignatureStatuses = async () => ({
        value: [{ confirmationStatus: badStatus, err: null, slot: 51 }],
      });
      await expect(f.adapters.receipt.getSignatureStatus('sig')).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_SIGNATURE_STATUS',
      });
    }
  });

  it('guards missing context in getAccount with STALE_ACCOUNT_CONTEXT and normalizes undefined value to null', async () => {
    const f = await makeFixture();
    f.connection.getAccountInfoAndContext = async () => ({ context: null, value: info(1) });
    await expect(f.adapters.receipt.getAccount(input.mint_address, 51)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'STALE_ACCOUNT_CONTEXT',
    });

    f.connection.getAccountInfoAndContext = async () => ({ context: { slot: 51 }, value: undefined });
    await expect(f.adapters.receipt.getAccount(input.mint_address, 51)).resolves.toBeNull();
  });

  it('guards malformed snapshot, simulation, and fee responses in simulateAndQuote without raw TypeError', async () => {
    const f1 = await makeFixture();
    f1.connection.getMultipleAccountsInfoAndContext = async () => ({ context: { slot: -1 }, value: [] });
    await expect(f1.adapters.launch.simulateAndQuote(f1.tx)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_ACCOUNT_SNAPSHOT',
    });

    const f2 = await makeFixture();
    f2.connection.simulateTransaction = async () => ({ context: { slot: 50 }, value: null });
    await expect(f2.adapters.launch.simulateAndQuote(f2.tx)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_SIMULATION_RESULT',
    });

    const f3 = await makeFixture();
    f3.connection.getFeeForMessage = async () => null;
    const quote = await f3.adapters.launch.simulateAndQuote(f3.tx);
    expect(quote.account_rent_lamports).toBeNull();
  });

  it('rejects valid base64 that is not a serialized Solana Message in getFeeForMessage with INVALID_MESSAGE_BASE64', async () => {
    const f = await makeFixture();
    await expect(f.adapters.launch.getFeeForMessage('AAAA')).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_MESSAGE_BASE64',
    });
  });

  it('guards malformed getLatestBlockhash responses with INVALID_BLOCKHASH_RESPONSE', async () => {
    const f = await makeFixture();
    for (const bad of [null, {}, { blockhash: '', lastValidBlockHeight: 100 }, { blockhash: BLOCKHASH, lastValidBlockHeight: -1 }, { blockhash: BLOCKHASH, lastValidBlockHeight: 1.5 }]) {
      f.connection.getLatestBlockhash = async () => bad;
      await expect(f.adapters.launch.getLatestBlockhash()).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_BLOCKHASH_RESPONSE',
      });
    }
  });

  it('guards sparse signatures, array meta, and malformed message in getTransaction without raw TypeError', async () => {
    const f = await makeFixture();
    const sparse = new Array<string>(2);
    sparse[0] = 'sig';
    f.connection.getTransaction = async () => ({
      slot: 51,
      meta: { err: null },
      transaction: { message: f.tx.compileMessage(), signatures: sparse },
    });
    await expect(f.adapters.receipt.getTransaction('sig')).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_TRANSACTION_SIGNATURES',
    });

    const arrayMeta = Object.assign([], { err: null });
    f.connection.getTransaction = async () => ({
      slot: 51,
      meta: arrayMeta,
      transaction: { message: f.tx.compileMessage(), signatures: ['sig'] },
    });
    await expect(f.adapters.receipt.getTransaction('sig')).resolves.toBeNull();

    for (const badMessage of [null, undefined, {}, { serialize: () => 'not-bytes' }, { serialize: () => { throw new Error('boom'); } }]) {
      f.connection.getTransaction = async () => ({
        slot: 51,
        meta: { err: null },
        transaction: { message: badMessage, signatures: ['sig'] },
      });
      await expect(f.adapters.receipt.getTransaction('sig')).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'MALFORMED_TRANSACTION_MESSAGE',
      });
    }
  });

  it('rejects non-canonical base64 padding bits in getFeeForMessage and simulateAndQuote', async () => {
    const f = await makeFixture();
    // Build a valid serialized message whose base64 representation ends with '=' or '=='
    const makePaddedTx = (dataLen: number) =>
      new Transaction({ feePayer: f.tx.feePayer!, recentBlockhash: BLOCKHASH }).add({
        keys: [],
        programId: PublicKey.default,
        data: Buffer.alloc(dataLen, 1),
      });
    let msgBytes = makePaddedTx(1).serializeMessage();
    if (msgBytes.length % 3 === 0) msgBytes = makePaddedTx(2).serializeMessage();
    const canonical = msgBytes.toString('base64');
    const padIndex = canonical.indexOf('=');
    expect(padIndex).toBeGreaterThan(0);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const prevIdx = alphabet.indexOf(canonical[padIndex - 1]!);
    // Flip bit 0 (an unused trailing padding bit when '=' or '==' is present)
    const nonCanonical =
      canonical.slice(0, padIndex - 1) + alphabet[prevIdx ^ 1]! + canonical.slice(padIndex);
    expect(nonCanonical).not.toBe(canonical);
    expect(Buffer.from(nonCanonical, 'base64').equals(msgBytes)).toBe(true);

    await expect(f.adapters.launch.getFeeForMessage(nonCanonical)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_MESSAGE_BASE64',
    });

    // In simulateAndQuote, a newly allocated account with non-canonical base64 ('AB==' vs 'AA==') must fail closed
    const message = f.tx.compileMessage();
    const writable = message.accountKeys.filter((_, i) => message.isAccountWritable(i));
    const payerIndex = writable.findIndex(k => k.equals(f.tx.feePayer!));
    const allocIndex = writable.findIndex((_, i) => i !== payerIndex);
    expect(allocIndex).toBeGreaterThanOrEqual(0);
    const pre = writable.map((_, i) => (i === allocIndex ? null : info(10_000_000)));
    const post = writable.map((k, i) =>
      i === allocIndex
        ? { ...info(1_000_000), owner: k.toBase58(), data: ['AB==', 'base64'] }
        : i === payerIndex
          ? { ...info(10_000_000 - 1_000_000 - 10_000), owner: k.toBase58(), data: ['', 'base64'] }
          : { ...info(10_000_000), owner: k.toBase58(), data: ['', 'base64'] },
    );
    f.connection.getMultipleAccountsInfoAndContext = async () => ({ context: { slot: 50 }, value: pre });
    f.connection.simulateTransaction = async () => ({ context: { slot: 50 }, value: { err: null, accounts: post } });
    const quote = await f.adapters.launch.simulateAndQuote(f.tx);
    expect(quote.account_rent_lamports).toBeNull();
  });
});
