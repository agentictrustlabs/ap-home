// AN ACCOUNT MADE UNDER THIS ESTATE'S EARLIER CONTRACTS MOVES BEFORE IT SIGNS ANYTHING (Ring 0 spec 447).
//
// The estate's contracts were replaced in place. The account keeps its address, its name, its credentials and everything
// recorded about it; what changes is the code it runs and the permission manager it answers to. Only the credential that
// owns the account can move it, so it happens here, at the next signature its owner makes: one operation that enters the
// bridge, completes the move and takes the new permission manager. All three or none.
//
// It comes first because the move voids what the account approved in the OLD approvals registry: a permission approved
// before it would stop verifying a moment later.
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';

const ACCOUNT_ABI = parseAbi([
  'function factory() view returns (address)',
  'function upgradeToAndCall(address newImplementation, bytes data) payable',
  'function completeMove(bytes custodyInit)',
  'function setDelegationManager(address delegationManager)',
]);

export interface PreviousGeneration { bridge: Address; factory: Address }
export interface GenerationReader {
  getCode(args: { address: Address }): Promise<string | undefined>;
  readContract(args: { address: Address; abi: typeof ACCOUNT_ABI; functionName: 'factory' }): Promise<unknown>;
}
export interface MoveCall { to: Address; value: bigint; data: Hex }

/** The three calls the account makes on itself, in this order. */
export function moveCalls(account: Address, bridge: Address, delegationManager: Address): MoveCall[] {
  const data = [
    encodeFunctionData({ abi: ACCOUNT_ABI, functionName: 'upgradeToAndCall', args: [bridge, '0x'] }),
    encodeFunctionData({ abi: ACCOUNT_ABI, functionName: 'completeMove', args: ['0x'] }),
    encodeFunctionData({ abi: ACCOUNT_ABI, functionName: 'setDelegationManager', args: [delegationManager] }),
  ];
  return data.map((d) => ({ to: account, value: 0n, data: d }));
}

/** Was this account made by the estate's previous factory, and has it not moved? An address with no code (not deployed
 *  yet: it is made by the current factory) and a wallet with borrowed code (EIP-7702: never asked) have nothing to move.
 *  A chain that cannot be read THROWS: the caller must not sign on a guess. */
export async function needsMove(reader: GenerationReader, account: Address, previousFactory: Address): Promise<boolean> {
  const code = (await reader.getCode({ address: account })) ?? '0x';
  if (code === '0x' || code.toLowerCase().startsWith('0xef0100')) return false;
  const factory = await reader.readContract({ address: account, abi: ACCOUNT_ABI, functionName: 'factory' });
  return typeof factory === 'string' && factory.toLowerCase() === previousFactory.toLowerCase();
}

type Outcome = { ok: true; txHash?: Hex } | { ok: false; error: string };

/** Moves each account once per page: callers that ask at the same time share one move, and a failed one is asked again. */
export function accountMover(deps: {
  previous: PreviousGeneration | null;
  delegationManager: Address;
  reader: () => GenerationReader;
  execute: (account: Address, sign: (h: Hex) => Promise<Hex>, calls: MoveCall[]) => Promise<Outcome>;
}): (account: Address, sign: (h: Hex) => Promise<Hex>) => Promise<{ moved: boolean }> {
  const asked = new Map<string, Promise<{ moved: boolean }>>();
  return (account, sign) => {
    const previous = deps.previous;
    if (!previous) return Promise.resolve({ moved: false });
    const key = account.toLowerCase();
    const running = asked.get(key);
    if (running) return running;
    const work = (async () => {
      if (!(await needsMove(deps.reader(), account, previous.factory))) return { moved: false };
      const r = await deps.execute(account, sign, moveCalls(account, previous.bridge, deps.delegationManager));
      if (!r.ok) throw new Error(`This account could not be updated to the current contracts, so nothing was signed. Try again. (${r.error})`);
      return { moved: true };
    })();
    asked.set(key, work);
    work.catch(() => { if (asked.get(key) === work) asked.delete(key); });
    return work;
  };
}
