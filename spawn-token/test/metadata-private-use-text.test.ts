import { describe, expect, it } from 'vitest';
import { validatePublicMetadata, validateText } from '../src/metadata.js';

// Private-use characters (general category Co) have no agreed glyph: they
// need a separately agreed font mapping, which the token page and wallets
// do not carry, so a name like "Neon\uE000Karaoke" renders with a blank or
// box where the private-use character sits and distinct names collapse to
// the same display. mods/check.mjs already refuses them in catalogue text
// for exactly this reason; validateText, the shared gate for token names,
// symbols and ids, let them through. New writes only: 'stored' re-reads
// keep the old rule so a previously stored entry stays readable.
describe('token text refuses private-use characters', () => {
  it.each([
    ['name carrying U+E000', 'Neon\uE000Karaoke'],
    ['name of only private-use characters', '\uE000\uF8FF'],
    ['supplementary private-use character', 'Neon\u{F0000}Karaoke'],
  ])('%s', (_label, value) => {
    expect(() => validateText(value, 32, 'INVALID_NAME')).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
  });

  it('refuses a description carrying a private-use character', () => {
    const metadata = {
      name: 'Neon Karaoke',
      symbol: 'SPWN',
      description: 'Fictional\uE001 archivist',
      image: 'https://assets.example.org/image.png',
      showName: true,
      createdOn: 'https://spawn.example.org',
    };
    expect(() => validatePublicMetadata(metadata)).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_DESCRIPTION' }),
    );
  });

  it('refuses fresh metadata names and symbols containing private-use code points', () => {
    const metadata = {
      name: 'Neon Karaoke', symbol: 'SPWN', description: 'Fictional archivist',
      image: 'https://assets.example.org/image.png', showName: true,
      createdOn: 'https://spawn.example.org',
    };
    expect(() => validatePublicMetadata({ ...metadata, name: 'Neon\uE000Karaoke' })).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
    expect(() => validatePublicMetadata({ ...metadata, symbol: 'SP\uE001WN' })).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_SYMBOL' }),
    );
  });

  it('keeps stored re-reads and ordinary text working', () => {
    expect(() => validateText('\uE000', 32, 'INVALID_NAME', { zeroWidth: 'stored' })).not.toThrow();
    expect(() => validateText('Neon\uE000Karaoke', 32, 'INVALID_NAME', { zeroWidth: 'visible' })).not.toThrow();
    expect(() => validateText('Neon\uE000Karaoke', 32, 'INVALID_NAME', { allowPrivateUse: true })).not.toThrow();
    expect(() => validateText('Neon\uE000\u200bKaraoke', 32, 'INVALID_NAME', { allowPrivateUse: true })).toThrow('INVALID_NAME');
    expect(() => validateText('Neon\uE000\uffffKaraoke', 32, 'INVALID_NAME', { allowPrivateUse: true })).toThrow('INVALID_NAME');
    expect(() => validateText('Neon\uE000\ud800Karaoke', 32, 'INVALID_NAME', { allowPrivateUse: true })).toThrow('INVALID_NAME');
    expect(() => validateText('Neon Karaoke', 32, 'INVALID_NAME')).not.toThrow();
    expect(() => validateText('Cafe\u0301 \u{1F600}', 32, 'INVALID_NAME')).not.toThrow();
  });
});
