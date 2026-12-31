import {describe,expect,it} from 'vitest';
import {validatePublicHttps,validatePublicMetadata,validateStoredLaunchUri,validateStoredReceiptUri} from '../src/metadata.js';
const publicValue={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
// WHATWG parsing resolves dot segments before any fetcher sees the URL, so a
// stored URI naming /public/../private.json is fetched as /private.json: the
// resource reviewed is not the resource retrieved, the same stored-vs-checked
// gap the percent-authority refusal closes for the host. New writes refuse
// dot segments (including %2e spellings); ordinary dotted filenames and
// percent-escapes elsewhere in the path stay allowed.
const dotSegmentUrls=[
 'https://assets.example.org/public/../private.json',
 'https://assets.example.org/public/%2e%2e/private.json',
 'https://assets.example.org/public/.%2e/private.json',
 'https://assets.example.org/a/./b.json',
 'https://assets.example.org/a/%2e/b.json',
 'https://assets.example.org/..',
];
describe('validatePublicHttps refuses dot-segment paths',()=>{
 it.each(dotSegmentUrls)('rejects %s as INVALID_PUBLIC_URL',url=>{
  expect(()=>validatePublicHttps(url)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:url})).toThrow('INVALID_PUBLIC_URL');
 });
 it('still accepts dotted filenames and percent-escapes in the path',()=>{
  expect(()=>validatePublicHttps('https://assets.example.org/agents/public-01.json')).not.toThrow();
  expect(()=>validatePublicHttps('https://assets.example.org/sha256%2Dabc..json')).not.toThrow();
  expect(()=>validatePublicHttps('https://assets.example.org/.../b.json')).not.toThrow();
 });
});

describe('public URL policy and retained reconstruction stay unchanged',()=>{
 it.each([
  'https://assets.example.org/public/..?v=1',
  'https://assets.example.org/public/%2e%2e#frag',
  'https://assets.example.org/public\\..\\private.json',
  'https://assets.example.org/a?next=/../b',
  'https://assets.example.org/a#/../b',
 ])('rejects existing forbidden query, fragment, or backslash form %s',url=>{
  expect(()=>validatePublicHttps(url)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:url})).toThrow('INVALID_PUBLIC_URL');
 });
 it.each([
  'https://assets.example.org/agents/public-01.json',
  'https://assets.example.org/sha256%2Dabc..json',
  'https://assets.example.org/.../b.json',
  'https://assets.example.org',
 ])('accepts ordinary metadata resource %s',url=>{
  expect(()=>validatePublicMetadata({...publicValue,image:url})).not.toThrow();
 });
 it('accepts bare host',()=>expect(()=>validatePublicHttps('https://assets.example.org')).not.toThrow());
 it('does not rewrite the existing stored launch or receipt rules',()=>{
  const retained='https://assets.example.org/public/../private.json';
  expect(()=>validateStoredLaunchUri(retained)).not.toThrow();
  expect(()=>validateStoredReceiptUri(retained)).not.toThrow();
 });
});
