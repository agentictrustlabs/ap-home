// A source payment is not a name purchase. The Commons desk catches a failed
// claim and sends the full price back in a second, independent bridge message.
// Only return a state. Receipts contain other people's operations and tickets.
import {
  createPublicClient, decodeAbiParameters, http, isAddress, namehash, parseAbi, parseAbiItem,
  parseAbiParameters, parseEventLogs, zeroAddress, zeroHash,
  type Address, type Hex, type TransactionReceipt,
} from 'viem';
import { encodeDeskRequest, isTreasuryEstateId, kindHash, nameBind, type FederationCoinConfig } from '../../src/lib/estate-services';
import { commonsGateway } from './commons-price';

type Request = { coin: FederationCoinConfig; treasury: Address | null; owner: Address; tld: string; label: string; tx: Hex; localRpc?: string };
type State = 'pending' | 'claimed' | 'refunding' | 'refunded' | 'unavailable';
const message = '(uint8 version, uint64 nonce, uint64 srcChain, uint64 dstChain, address from, address to, uint256 amount, bytes data)';
const sent = parseAbiItem(`event MessageSent(bytes32 indexed hash, uint64 indexed dstChain, address indexed from, address to, uint256 amount, ${message} message)`);
const received = parseAbiItem('event MessageReceived(bytes32 indexed hash, uint64 indexed srcChain, address indexed to, uint256 amount)');
const paid = parseAbiItem('event Paid(bytes32 indexed estate, bytes32 indexed rule, address indexed person, uint64 chainId, address service, bytes32 kind, uint256 amount, bytes32 message)');
const deskEvents = parseAbi([
  'event NameClaimedFrom(uint64 indexed srcChain, address indexed payer, bytes32 indexed node, string label, uint256 price)',
  'event Refunded(uint64 indexed srcChain, address indexed payer, uint256 amount, bytes32 message, bytes reason)',
]);
const purchased = parseAbiItem('event NamePurchased(address indexed owner, address indexed payer, bytes32 indexed childNode, string label, uint256 price, bytes32 domain)');
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const ticket = parseAbiParameters('(bytes32 parentNode, string label, address owner, address payer, uint256 price, bytes32 domain, uint256 expiry, bytes32 nonce), bytes, address');
const bridgeAbi = parseAbi(['function sent(bytes32) view returns (bool)', 'function spent(bytes32) view returns (bool)']);
const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
const hash = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-f]{64}$/i.test(x) && x !== zeroHash;
function check(v: unknown): asserts v { if (!v) throw Error('payment evidence unavailable'); }
function one<T>(rows: T[]) { check(rows.length === 1); return rows[0]!; }
function reader(url: string) {
  check(new URL(url).protocol === 'https:');
  return createPublicClient({ transport: http(url, { timeout: 5_000, retryCount: 0, fetchOptions: { redirect: 'manual' } }) });
}
type Reader = ReturnType<typeof reader>;
const LOOK_AGAIN_MS = 200;

async function receipt(client: Reader, tx: Hex) {
  const r = await client.getTransactionReceipt({ hash: tx });
  check(r.status === 'success' && r.transactionHash === tx && hash(r.blockHash) && r.blockNumber > 0n);
  return r;
}
function logs(r: TransactionReceipt, address: Address) {
  const rows = r.logs.filter(l => same(l.address, address));
  check(rows.every(l => !l.removed && l.transactionHash === r.transactionHash &&
    l.blockHash === r.blockHash && l.blockNumber === r.blockNumber));
  return rows;
}

// The configured bridge's sent/spent mappings bind each leg to a real
// transfer. Restrict receipt searches to one indexed message and a fixed
// recent window. Missing history must not turn into a pending payment.
// `until`: a message not received yet is asked about again until then, so the
// page hears when it lands and not at its next question (Ring 0 spec 466 L33).
async function delivery(from: Reader, to: Reader, bridge: Address, id: Hex, src: bigint, recipient: Address, amount: bigint, until = 0) {
  check(hash(id));
  let [sentHere, tip] = await Promise.all([
    from.readContract({ address: bridge, abi: bridgeAbi, functionName: 'sent', args: [id] }),
    to.getBlockNumber({cacheTime:0}),
  ]);
  check(sentHere === true);
  for (;;) {
    const spent = await to.readContract({ address: bridge, abi: bridgeAbi, functionName: 'spent', args: [id], blockNumber: tip });
    if (spent === true) break;
    check(spent === false);
    if (Date.now() >= until) return null;
    await new Promise(r => setTimeout(r, LOOK_AGAIN_MS));
    tip = await to.getBlockNumber({cacheTime:0});
  }
  const first = tip >= 1024n ? tip - 1023n : 0n;
  const hit = one(await to.getLogs({ address: bridge, event: received, args: { hash: id },
    fromBlock: first, toBlock: tip, strict: true }));
  check(!hit.removed && same(hit.address, bridge) && hash(hit.transactionHash) &&
    hit.args.hash === id && hit.blockNumber >= first && hit.blockNumber <= tip);
  const r = await receipt(to, hit.transactionHash);
  check(r.blockNumber === hit.blockNumber && r.blockHash === hit.blockHash);
  const arrival = one(parseEventLogs({ abi:[received], logs:logs(r, bridge) }).filter(e => e.args.hash === id));
  check(arrival.logIndex === hit.logIndex && arrival.args.srcChain === src &&
    same(arrival.args.to, recipient) && arrival.args.amount === amount);
  return r;
}

function sends(r: TransactionReceipt, bridge: Address, src: bigint, dst: bigint, to: Address) {
  return parseEventLogs({ abi:[sent], logs:logs(r, bridge) }).map(l => l.args).filter(e => {
    const m = e.message;
    return m.version === 1 && m.srcChain === src && m.dstChain === dst && e.dstChain === dst &&
      same(e.from, m.from) && same(e.to, to) && same(m.to, to) && e.amount === m.amount && e.amount > 0n;
  });
}

/** `waitMs`: how long to stand by for a payment that has left and not arrived. */
export async function commonsPayment(o: Request, waitMs = 0): Promise<{state:State}> {
  const until = Date.now() + waitMs;
  try {
    const { coin, treasury, owner, tld, label, localRpc } = o;
    const { bridge, desk, credits, chainId, commonsChainId } = coin;
    const sub = coin.commonsSubregistries[tld];
    check(sub && isAddress(sub) && /^[a-z0-9-]{1,63}$/.test(tld) && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(label));
    check(hash(o.tx) && isAddress(owner) && owner !== zeroAddress && chainId !== commonsChainId && localRpc);
    const local = reader(localRpc);
    // Four questions that do not depend on each other. Commons' own chain id is judged before anything of its is used.
    const opening = commonsGateway((input, init) => fetch(input, { ...init, redirect: 'manual' })).then(async url => {
      const client = reader(url);
      return { client, id: await client.getChainId() };
    });
    opening.catch(() => undefined); // judged below
    const [localId, source] = await Promise.all([local.getChainId(), receipt(local, o.tx.toLowerCase() as Hex)]);
    check(localId === chainId);
    const src = BigInt(chainId), dst = BigInt(commonsChainId);
    const send = one(sends(source, bridge, src, dst, desk));
    const [t, signature, back] = decodeAbiParameters(ticket, send.message.data);
    check(t.parentNode === namehash(tld) && t.label === label && same(t.owner, owner) &&
      same(t.payer, desk) && t.price === send.amount && signature !== '0x' &&
      encodeDeskRequest(t, signature, back) === send.message.data);
    const payer = same(send.from, credits) ? treasury : owner;
    check(payer && payer !== zeroAddress);
    if (same(send.from, credits)) {
      check(same(back, payer));
      const payment = one(parseEventLogs({ abi:[paid], logs:logs(source, credits) }).filter(l => l.args.message === send.hash)).args;
      check(isTreasuryEstateId(payment.estate, payer) && same(payment.person, owner) &&
        payment.kind === kindHash('naming') && payment.chainId === dst &&
        same(payment.service, desk) && payment.amount === t.price);
    } else check(same(send.from, owner) && same(back, zeroAddress));

    const { client: commons, id: commonsId } = await opening;
    check(commonsId === commonsChainId);
    const result = await delivery(local, commons, bridge, send.hash, src, desk, t.price, until);
    if (!result) return {state:'pending'};
    const decision = one(parseEventLogs({ abi:deskEvents, logs:logs(result, desk) }));
    check(decision.args.srcChain === src && same(decision.args.payer, payer));
    if (decision.eventName === 'NameClaimedFrom') {
      const node = nameBind(t.parentNode, t.label);
      check(decision.args.node === node && decision.args.label === label && decision.args.price === t.price);
      const purchase = one(parseEventLogs({ abi:[purchased], logs:logs(result, sub) })).args;
      check(purchase.childNode === node && same(purchase.owner, owner) && same(purchase.payer, desk) &&
        purchase.label === label && purchase.price === t.price && purchase.domain === t.domain);
      return {state:'claimed'};
    }
    const refund = decision.args;
    check(refund.amount === t.price && hash(refund.message));
    const backToSource = one(sends(result, bridge, dst, src, payer).filter(e => e.hash === refund.message));
    check(same(backToSource.from, desk) && backToSource.amount === t.price && backToSource.message.data === '0x');
    const returned = await delivery(commons, local, bridge, refund.message, dst, payer, t.price);
    if (!returned) return {state:'refunding'};
    one(parseEventLogs({ abi:[transfer], logs:logs(returned, coin.coin) }).filter(l =>
      same(l.args.from, zeroAddress) && same(l.args.to, payer) && l.args.value === t.price));
    return {state:'refunded'};
  } catch {
    // RPC errors may contain authenticated gateway URLs. Never echo or log.
    return {state:'unavailable'};
  }
}
