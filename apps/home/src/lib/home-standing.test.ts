import { describe, expect, it } from 'vitest';
import { addressOfAgent, homeStanding, type StandingReader } from './home-standing';

const ESTATE = '0x107060f796bdf2495C6Ce9074ED49fe785bfFE0b';
const EARLIER = '0xf7855250B3363AB7649B10957d8908A9AFcdD4B5';
const ACCOUNT = '0x3f540b6619be84fee8f137743cd6ba6c094b7a63';

const reader = (code: string | undefined, entryPoint?: string | Error): StandingReader => ({
  getCode: async () => code,
  readContract: async () => {
    if (entryPoint instanceof Error) throw entryPoint;
    return entryPoint;
  },
});

describe('homeStanding', () => {
  it('an account bound to the estate’s EntryPoint is current, whatever the address case', async () => {
    expect(await homeStanding(reader('0x6080', ESTATE.toLowerCase()), ACCOUNT, ESTATE)).toBe('current');
  });
  it('an account bound to an earlier generation’s EntryPoint is retired', async () => {
    expect(await homeStanding(reader('0x6080', EARLIER), ACCOUNT, ESTATE)).toBe('retired');
  });
  it('an address with no code is undeployed and its EntryPoint is never asked', async () => {
    expect(await homeStanding(reader('0x', new Error('must not be read')), ACCOUNT, ESTATE)).toBe('undeployed');
    expect(await homeStanding(reader(undefined, new Error('must not be read')), ACCOUNT, ESTATE)).toBe('undeployed');
  });
  it('an EIP-7702 designator is not judged', async () => {
    expect(await homeStanding(reader('0xef0100' + '11'.repeat(20), new Error('must not be read')), ACCOUNT, ESTATE)).toBe('current');
  });
  it('an unreadable chain throws', async () => {
    await expect(homeStanding(reader('0x6080', new Error('rpc down')), ACCOUNT, ESTATE)).rejects.toThrow('rpc down');
  });
});

describe('addressOfAgent', () => {
  it('reads the address from a canonical id or a bare address', () => {
    expect(addressOfAgent('eip155:34348:' + ACCOUNT)).toBe(ACCOUNT);
    expect(addressOfAgent(ACCOUNT)).toBe(ACCOUNT);
    expect(addressOfAgent('nobody')).toBeNull();
  });
});
